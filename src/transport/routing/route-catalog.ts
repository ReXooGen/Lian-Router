// Routing snapshot: builds the RouteSnapshot from the persisted model catalog.

import { asc, eq } from "drizzle-orm";
import type { LianRouterDatabase } from "../../persistence/postgres";
import {
  models,
  modelAliases,
  modelCombos,
  networkPools,
  poolRoutingSettings,
  providerAccounts,
  providerRoutingSettings,
  providers,
  tenantDisabledModels,
  cliToolMappings,
  xingchiVendorSessions,
} from "../../persistence/schema";
import "../../providers/integrations/claude-code/claude-oauth";
import "../../providers/integrations/codex/codex-oauth";
import { resolveTenantOverride } from "../../persistence/tenant-scope";
import {
  type RouteCandidate,
  type ComboDefinition,
  type PoolRoutingSetting,
  type ProviderRoutingMap,
  type RouteSnapshot,
  type SnapshotBuilder,
} from "./route-model";
import { DEFAULT_PROXY_BYPASS_PROVIDER_IDS } from "../../providers/provider-registry";
import { parseAccountModelCatalog } from "../../providers/discovery/account-catalog";
import type { WireFamily } from "../canonical-model";

const CLAUDE_MODEL_FAMILIES = new Set(["opus", "sonnet", "haiku", "fable", "mythos"]);

export function cliMappingSourceKeys(toolId: string, sourceModel: string): readonly string[] {
  if (toolId !== "claude") return [sourceModel];
  const normalized = sourceModel.trim().toLowerCase();
  const family =
    CLAUDE_MODEL_FAMILIES.has(normalized)
      ? normalized
      : /^claude-(opus|sonnet|haiku|fable|mythos)(?:-|$)/.exec(normalized)?.[1];
  if (normalized.includes("/") || family === undefined) return [sourceModel];
  return [...new Set([
    sourceModel,
    family,
    `claude-${family}-5`,
    `claude-${family}-5-1`,
    `claude-${family}-4-6`,
    `claude-${family}-4-5`,
  ])];
}
/**
 * Builds the routing `RouteSnapshot` from the persisted catalog
 * (`providers`, `models`, `provider_accounts`). Consumed by
 * `InMemoryRouteSnapshotService` as its `SnapshotBuilder`.
 *
 * Built-in definitions are materialized before snapshots are read. The
 * `models` DB table is authoritative for routing; compiled definitions are
 * only startup seed data. Custom/BYOK and live-discovered models are stored
 * in the same table.
 *
 * Tenant-aware: a provider with `providers.tenant_id = NULL` is global
 * (every built-in, plus any pool-wide custom provider) and its candidates
 * carry `tenant_id: null`, matching every request regardless of tenant. A
 * provider with `providers.tenant_id` set (BYOK) only pairs with accounts
 * owned by that exact same tenant, and its candidates carry that tenant id
 * — `RoutingEngine.plan()` filters candidates by the requesting tenant.
 */

type RouteCandidateWithHealth = RouteCandidate & {
  health_status?: "cooldown" | "disabled" | "unhealthy";
  /** Mutated below while the health verdict is applied; `RouteCandidate` keeps
   * it readonly for consumers, which is the whole point. */
  cooldown_until?: number;
};

/**
 * Projects one model row's metadata into the capability gates the router
 * filters candidates by. Exported so the projection contract is unit-testable
 * without a database.
 */
export function buildCapabilityProfile(row: {
  modalities: unknown;
  reasoning: boolean;
  toolCall: boolean;
  webSearch: boolean;
  wireFamily: WireFamily;
}): Record<string, boolean> {
  const mods =
    row.modalities != null && typeof row.modalities === "object"
      ? (row.modalities as { input?: unknown[]; output?: unknown[] })
      : {};
  const inputMods = Array.isArray(mods.input) ? mods.input : [];
  const outputMods = Array.isArray(mods.output) ? mods.output : [];
  // The canonical chat / responses / messages request codecs all encode
  // `image`, `document`/`file`, and `audio` parts, so every codec-backed route
  // can carry them; only a bespoke `native` adapter (Cursor, Devin) has no
  // generic rich-content path. Treating the codec families as capable by
  // default keeps pass-through behavior instead of degrading a caller's
  // attachment to text on the strength of a metadata guess. An explicit
  // modality still wins, so a catalog can declare support for a native adapter
  // too. Whether a given upstream model accepts the part is the upstream's
  // call — a capability declared here only decides whether the router strips
  // the part before it ever sees it.
  // Embeddings carry no chat capability at all: claiming tools/reasoning on
  // that route would let a caller believe a request shape it can never serve.
  if (row.wireFamily === "embeddings") {
    return {
      image: false,
      document: false,
      audio: false,
      mediaGeneration: false,
      tools: false,
      parallelToolCalls: false,
      reasoning: false,
      reasoningEncryptedContent: false,
      webSearch: false,
      responseJsonObject: false,
      responseJsonSchema: false,
      promptCaching: false,
    };
  }
  const codecEncodesRichContent = row.wireFamily !== "native";
  // Reasoning and tools are never stripped here. A `false` flag — whether a
  // discovered row recorded it for lack of metadata, or a catalog row set it
  // explicitly — must not become a silent rewrite of a request the caller
  // asked for. The upstream decides whether it can serve them and returns its
  // own error if it cannot.
  return {
    image: inputMods.includes("image") || codecEncodesRichContent,
    document: inputMods.includes("document") || codecEncodesRichContent,
    audio: inputMods.includes("audio") || codecEncodesRichContent,
    mediaGeneration: outputMods.includes("image"),
    tools: true,
    parallelToolCalls: true,
    reasoning: true,
    reasoningEncryptedContent: true,
    webSearch: row.webSearch,
    responseJsonObject: true,
    responseJsonSchema: true,
    promptCaching: true,
  };
}

/** One persisted model row ready for candidate construction. */
interface MergedModelRow {
  providerId: string;
  modelId: string;
  source: string | null;
  wireFamily: WireFamily;
  endpointPath: string;
  modalities: unknown;
  reasoning: boolean;
  toolCall: boolean;
  webSearch: boolean;
  enabled: boolean;
}

/**
 * Converts persisted model rows into candidate input. Seed materialization is
 * performed before this function runs, so no static-vs-DB merge is needed.
 */
function mergeModelCatalog(
  dbRows: readonly ModelRouteRow[],
): MergedModelRow[] {
  return dbRows
    .filter((row) => row.enabled)
    .map((row) => ({
      providerId: row.providerId,
      modelId: row.modelId,
      source: row.source,
      wireFamily: row.wireFamily as WireFamily,
      endpointPath: row.endpointPath,
      modalities: row.modalities,
      reasoning: row.reasoning,
      toolCall: row.toolCall,
      webSearch: row.webSearch,
      enabled: row.enabled,
    }));
}

/**
 * Column projections for the snapshot read.
 *
 * The builder reads a handful of fields from each table, but the read used to
 * be a bare `select()` — every column of all ten tables, including
 * `provider_accounts.credential_ciphertext` and `network_pools.
 * endpoint_config`, which the snapshot never touches. That ciphertext is the
 * largest thing the gateway stores per account, and the snapshot is rebuilt on
 * every catalog change, so the bytes were transferred and then discarded on
 * every rebuild. The projection keeps the query count at ten and drops the
 * payload to what is actually read.
 *
 * Each object doubles as the row type (`ModelRouteRow` and friends are derived
 * from it), so a column added here is automatically typed, and a column the
 * builder starts reading but is missing here fails to compile rather than
 * silently reading `undefined`.
 */
const PROVIDER_COLUMNS = {
  id: providers.id,
  tenantId: providers.tenantId,
  requiresAccount: providers.requiresAccount,
} as const;

const MODEL_COLUMNS = {
  providerId: models.providerId,
  modelId: models.modelId,
  source: models.source,
  wireFamily: models.wireFamily,
  endpointPath: models.endpointPath,
  modalities: models.modalities,
  reasoning: models.reasoning,
  toolCall: models.toolCall,
  webSearch: models.webSearch,
  enabled: models.enabled,
} as const;

const ACCOUNT_COLUMNS = {
  id: providerAccounts.id,
  providerId: providerAccounts.providerId,
  tenantId: providerAccounts.tenantId,
  label: providerAccounts.label,
  status: providerAccounts.status,
  isPrimary: providerAccounts.isPrimary,
  vendorSessionId: providerAccounts.vendorSessionId,
  vendorKeyId: providerAccounts.vendorKeyId,
  vendorGroupId: providerAccounts.vendorGroupId,
  maxInflight: providerAccounts.maxInflight,
  networkPoolId: providerAccounts.networkPoolId,
  bypassProxy: providerAccounts.bypassProxy,
  cooldownUntil: providerAccounts.cooldownUntil,
  modelCooldowns: providerAccounts.modelCooldowns,
  modelCatalog: providerAccounts.modelCatalog,
  systemPrompt: providerAccounts.systemPrompt,
} as const;

const ALIAS_COLUMNS = {
  tenantId: modelAliases.tenantId,
  alias: modelAliases.alias,
  targetModel: modelAliases.targetModel,
} as const;

const COMBO_COLUMNS = {
  tenantId: modelCombos.tenantId,
  name: modelCombos.name,
  members: modelCombos.members,
  strategy: modelCombos.strategy,
} as const;

const ROUTING_COLUMNS = {
  providerId: providerRoutingSettings.providerId,
  tenantId: providerRoutingSettings.tenantId,
  strategy: providerRoutingSettings.strategy,
  rotateCount: providerRoutingSettings.rotateCount,
  maxInflight: providerRoutingSettings.maxInflight,
  enabled: providerRoutingSettings.enabled,
  bypassProxy: providerRoutingSettings.bypassProxy,
  systemPrompt: providerRoutingSettings.systemPrompt,
} as const;

const POOL_COLUMNS = {
  id: networkPools.id,
  tenantId: networkPools.tenantId,
  status: networkPools.status,
  maxInflight: networkPools.maxInflight,
  weight: networkPools.weight,
} as const;

const DISABLED_MODEL_COLUMNS = {
  tenantId: tenantDisabledModels.tenantId,
  providerId: tenantDisabledModels.providerId,
  modelId: tenantDisabledModels.modelId,
  endpointPath: tenantDisabledModels.endpointPath,
} as const;

const CLI_MAPPING_COLUMNS = {
  tenantId: cliToolMappings.tenantId,
  toolId: cliToolMappings.toolId,
  sourceModel: cliToolMappings.sourceModel,
  targetModel: cliToolMappings.targetModel,
  enabled: cliToolMappings.enabled,
} as const;

const POOL_SETTING_COLUMNS = {
  tenantId: poolRoutingSettings.tenantId,
  strategy: poolRoutingSettings.strategy,
  rotateCount: poolRoutingSettings.rotateCount,
} as const;

/** A row of `models` as this module reads it. */
type ModelRouteRow = { [K in keyof typeof MODEL_COLUMNS]: (typeof models.$inferSelect)[K] };

/** Snapshot load result from the 10-table catalog read. */
type RouteCatalogSnapshotResult = Omit<RouteSnapshot, "revision" | "created_at"> & { created_at?: number };

/** Repository abstracting database queries for the route catalog snapshot. */
class RouteCatalogRepository {
  constructor(private readonly db: LianRouterDatabase) {}

  async loadRouteCatalogSnapshot(tenantId?: string): Promise<RouteCatalogSnapshotResult> {
    const [providerRows, modelRows, accountRows, aliasRows, comboRows, routingRows, poolRows, disabledModelRows, cliMappingRows, poolSettingRows, vendorSessionRows] =
      await Promise.all([
        this.db.select(PROVIDER_COLUMNS).from(providers).where(eq(providers.enabled, true)),
        this.db.select(MODEL_COLUMNS).from(models),
        this.db
          .select(ACCOUNT_COLUMNS)
          .from(providerAccounts)
          .orderBy(asc(providerAccounts.status), asc(providerAccounts.createdAt), asc(providerAccounts.id)),
        this.db.select(ALIAS_COLUMNS).from(modelAliases),
        this.db.select(COMBO_COLUMNS).from(modelCombos),
        this.db.select(ROUTING_COLUMNS).from(providerRoutingSettings),
        this.db.select(POOL_COLUMNS).from(networkPools),
        this.db.select(DISABLED_MODEL_COLUMNS).from(tenantDisabledModels),
        this.db.select(CLI_MAPPING_COLUMNS).from(cliToolMappings),
        this.db.select(POOL_SETTING_COLUMNS).from(poolRoutingSettings),
        this.db.select({ id: xingchiVendorSessions.id, tenantId: xingchiVendorSessions.tenantId }).from(xingchiVendorSessions),
      ]);
    const mergedModelRows = mergeModelCatalog(modelRows);
    const vendorSessionTenants = new Map(vendorSessionRows.map(session => [session.id, session.tenantId]));
    const accountModelIds = new Map(accountRows.map(account => [
      account.id,
      new Set(parseAccountModelCatalog(account.modelCatalog).map(entry => entry.modelId)),
    ]));

    // Compile tenant-scoped disables into a lookup keyed by the same
    // composite identity the `models` table uses. A disabled key suppresses
    // the candidate whose account belongs to that tenant.
    const disabledModelKeys = new Set<string>(
      disabledModelRows.map(
        (row) => `${row.tenantId}:${row.providerId}:${row.modelId}:${row.endpointPath}`,
      ),
    );

    const providerTenantById = new Map<string, string | null>(
      providerRows.map((p) => [p.id, p.tenantId]),
    );
    const requiresAccountById = new Map<string, boolean>(
      providerRows.map((p) => [p.id, p.requiresAccount]),
    );
    // Every active (non-disabled) pool a tenant owns, available for
    // automatic per-request selection — see `resolveNetworkPools` below.
    const activePoolsByTenant = new Map<
      string,
      Array<{ id: string; maxInflight: number; weight: number }>
    >();
    const configuredPoolTenants = new Set<string>();
    for (const pool of poolRows) {
      configuredPoolTenants.add(pool.tenantId);
      if (pool.status !== "active") continue;
      if (!pool.tenantId) continue;
      const list = activePoolsByTenant.get(pool.tenantId) ?? [];
      list.push({ id: pool.id, maxInflight: pool.maxInflight ?? 10, weight: pool.weight ?? 100 });
      activePoolsByTenant.set(pool.tenantId, list);
    }

    // Per-tenant pool selection strategy; an absent row reads as the
    // `least_loaded` default at selection time.
    const poolRouting: Record<string, PoolRoutingSetting> = {};
    for (const row of poolSettingRows) {
      if (tenantId === undefined || row.tenantId === tenantId) {
        poolRouting[row.tenantId] = { strategy: row.strategy, rotateCount: row.rotateCount };
      }
    }

    // Build per-tenant per-provider routing preferences before the
    // candidates loop below, since bypassProxy has to be known while
    // deciding each candidate's network pool set. Global settings
    // (tenant_id IS NULL) are stored under sentinel "__global__".
    const providerRouting: Record<string, Record<string, ProviderRoutingMap[string][string]>> = {};
    for (const row of routingRows) {
      const tenantKey = row.tenantId ?? "__global__";
      const bucket = (providerRouting[tenantKey] ??= {});
      bucket[row.providerId] = {
        strategy: row.strategy as ProviderRoutingMap[string][string]["strategy"],
        rotateCount: row.rotateCount ?? 1,
        maxInflight: row.maxInflight,
        enabled: row.enabled,
        bypassProxy: row.bypassProxy,
        systemPrompt: row.systemPrompt,
      };
    }
    /** Tenant-specific setting wins over global; an unconfigured provider
     * falls back to `DEFAULT_PROXY_BYPASS_PROVIDER_IDS`, mirroring the same
     * default `DrizzleProviderDetailStore.getRouting` reports to the API —
     * so the dashboard's displayed default and the real dispatch decision
     * never disagree. */
    function resolveBypassProxy(providerId: string, rowTenantId: string | null): boolean {
      const effectiveTenantId = rowTenantId;
      const tenantSetting = effectiveTenantId ? providerRouting[effectiveTenantId]?.[providerId] : undefined;
      const globalSetting = providerRouting.__global__?.[providerId];
      return resolveTenantOverride(
        tenantSetting?.bypassProxy,
        globalSetting?.bypassProxy,
        DEFAULT_PROXY_BYPASS_PROVIDER_IDS.has(providerId),
      );
    }

    /** Per-account concurrency ceiling. An explicit account value wins; the
     * provider routing panel's `maxInflight` is the per-provider default for
     * accounts that set nothing. `undefined` means UNLIMITED for that account
     * — an empty field never falls back to the deployment ceiling.
     * Tenant setting wins over global, mirroring bypassProxy. */
    function resolveMaxInflight(
      providerId: string,
      rowTenantId: string | null,
      accountMaxInflight: number | null | undefined,
    ): number | undefined {
      const tenantSetting = rowTenantId
        ? providerRouting[rowTenantId]?.[providerId]?.maxInflight
        : undefined;
      const globalSetting = providerRouting.__global__?.[providerId]?.maxInflight;
      const resolved = accountMaxInflight ?? tenantSetting ?? globalSetting;
      return resolved === null || resolved === undefined ? undefined : resolved;
    }

    /** Text this provider wants prepended to every request, or `undefined`
     * when it configured none.
     *
     * Resolved per field rather than as a whole row: editing any routing
     * setting materializes a tenant row carrying `NULL` for the prompt, and
     * whole-row precedence would let that row blank a prompt set globally. The
     * provider-detail store reads the same chain, so the card and the wire
     * cannot disagree. */
    function resolveSystemPrompt(providerId: string, rowTenantId: string | null): string | undefined {
      const tenantPrompt = rowTenantId
        ? providerRouting[rowTenantId]?.[providerId]?.systemPrompt
        : undefined;
      const globalPrompt = providerRouting.__global__?.[providerId]?.systemPrompt;
      // `null` is the column's "nothing configured"; the candidate field is
      // absent rather than null, so dispatch can skip the merge entirely.
      return resolveTenantOverride(tenantPrompt, globalPrompt, undefined) ?? undefined;
    }

    /** Spreads `system_prompt` only when the resolved prompt is present.
     * Written as a helper because `exactOptionalPropertyTypes` rejects a
     * conditional `{ key: value | undefined }` — the absent case must omit the
     * key entirely, not carry `undefined`. */
    function withSystemPrompt(prompt: string | undefined): { system_prompt?: string } {
      return prompt === undefined ? {} : { system_prompt: prompt };
    }

    /** Every active pool the account's tenant owns — dispatch picks the
     * least-loaded/non-cooldown one per request (`tryAcquireAvailablePool`),
     * never an admin-pinned single pool. */
    function resolveNetworkPools(
      providerId: string,
      rowTenantId: string | null,
    ):
      | {
          ids: readonly string[];
          limits: Record<string, number>;
          weights: Record<string, number>;
          routing?: PoolRoutingSetting & { tenantId: string };
        }
      | undefined {
      if (!rowTenantId || resolveBypassProxy(providerId, rowTenantId)) return undefined;
      if (!configuredPoolTenants.has(rowTenantId)) return undefined;
      const pools = activePoolsByTenant.get(rowTenantId) ?? [];
      const limits: Record<string, number> = {};
      const weights: Record<string, number> = {};
      for (const pool of pools) {
        limits[pool.id] = pool.maxInflight;
        weights[pool.id] = pool.weight;
      }
      const routing = poolRouting[rowTenantId];
      return {
        ids: pools.map((pool) => pool.id),
        limits,
        weights,
        ...(routing ? { routing: { tenantId: rowTenantId, ...routing } } : {}),
      };
    }

    /**
     * The pool one bound account must egress through, resolved from the
     * snapshot's active-pool index.
     *
     * `undefined` means the binding cannot be honored — the pool was deleted,
     * is owned by another tenant, or is not `active`. The caller marks the
     * account unroutable rather than falling back to the tenant pool group or
     * to a direct dial: the binding is the account's egress identity, and
     * either fallback would send the credential from an address the upstream
     * never saw it from.
     *
     * A bound pool ignores `bypassProxy`: that setting says the *provider*
     * dials direct by default, and an explicit per-account binding is a
     * narrower, more deliberate statement than a provider-wide default.
     */
    function resolveBoundPool(
      poolId: string,
      rowTenantId: string | null,
    ): { id: string; maxInflight: number; weight: number } | undefined {
      if (!rowTenantId) return undefined;
      const pool = activePoolsByTenant.get(rowTenantId)?.find((entry) => entry.id === poolId);
      return pool;
    }

    // Keep disabled accounts as restricted-policy evidence only. Unrestricted
    // candidates and zero-usable-account placeholders retain their old shape.
    // Built-in providers are global while their accounts may be tenant-owned.
    const accountsByProvider = new Map<string, typeof accountRows>();
    for (const account of accountRows) {
      const list = accountsByProvider.get(account.providerId) ?? [];
      list.push(account);
      accountsByProvider.set(account.providerId, list);
    }

    const candidates: RouteCandidateWithHealth[] = [];
    const unavailableCandidates: RouteCandidateWithHealth[] = [];
    for (const model of mergedModelRows) {
      const providerTenantId = providerTenantById.get(model.providerId);
      if (providerTenantId === undefined) continue;
      const accounts = accountsByProvider.get(model.providerId) ?? [];
      const capabilityProfile = buildCapabilityProfile(model);
      if (!accounts.some(account => account.status !== "disabled")) {
        const providerRequiresAccount = requiresAccountById.get(model.providerId) ?? true;
        if (!providerRequiresAccount) {
          // Public models inherit active pools for each tenant that has active pools
          for (const tId of configuredPoolTenants) {
            const tenantPools = resolveNetworkPools(model.providerId, tId);
            if (tenantPools) {
              const tenantCandidate: RouteCandidateWithHealth = {
                provider_id: model.providerId,
                model_id: model.modelId,
                wire_family: model.wireFamily as WireFamily,
                endpoint: model.endpointPath,
                capability_profile: capabilityProfile,
                tenant_id: tId,
                requires_account: false as const,
                network_pool_ids: tenantPools.ids,
                network_pool_required: true,
                network_pool_limits: tenantPools.limits,
                network_pool_weights: tenantPools.weights,
                ...(tenantPools.routing ? { network_pool_routing: tenantPools.routing } : {}),
                ...withSystemPrompt(resolveSystemPrompt(model.providerId, tId)),
              };
              if (tenantId === undefined || tenantId === tId) {
                candidates.push(tenantCandidate);
              }
            }
          }
        }
        /**
         * Whether this tenant has a pool egress a request could actually use.
         *
         * `activePoolsByTenant` is the honest signal for "the tenant has a
         * working pool", not `resolveNetworkPools(...) !== undefined`: that
         * function also answers `undefined` for a tenant whose pool rows are all
         * disabled or cooling, and suppressing on it would take away the only
         * route such a tenant has. A provider-level `bypassProxy` is the other
         * side of the same coin — the pools are active but the operator asked
         * for direct, so the pooled candidate is never emitted and the direct
         * candidate must stay.
         */
        const hasPooledEgress =
          tenantId !== undefined &&
          (activePoolsByTenant.get(tenantId)?.length ?? 0) > 0 &&
          !resolveBypassProxy(model.providerId, tenantId);
        // The credential-less candidate is the fallback for a tenant with no
        // working pool, never a second chance at direct egress beside one: a
        // tenant whose pools are configured must not have the request leave
        // from its own address when every pool is saturated or cooling. The
        // global build (`tenantId === undefined`) has no requesting tenant, so
        // it keeps emitting it for the tenants that own no pool. The disabled
        // placeholder of a provider that *does* require an account is never
        // dialed either way, and dropping it would turn `accounts_unavailable`
        // into `model_not_found`.
        if (providerRequiresAccount || !hasPooledEgress) {
          const networkPools = providerRequiresAccount
            ? undefined
            : resolveNetworkPools(model.providerId, providerTenantId);
          const candidate: RouteCandidateWithHealth = {
            provider_id: model.providerId,
            model_id: model.modelId,
            wire_family: model.wireFamily as WireFamily,
            endpoint: model.endpointPath,
            capability_profile: capabilityProfile,
            tenant_id: providerTenantId,
            ...(providerRequiresAccount
              ? { health_status: "disabled" as const }
              : { requires_account: false as const }),
            ...(networkPools
              ? {
                  network_pool_ids: networkPools.ids,
                  network_pool_required: true,
                  network_pool_limits: networkPools.limits,
                  network_pool_weights: networkPools.weights,
                  ...(networkPools.routing ? { network_pool_routing: networkPools.routing } : {}),
                }
              : {}),
            ...withSystemPrompt(resolveSystemPrompt(model.providerId, providerTenantId)),
          };
          if (tenantId === undefined || candidate.tenant_id === null || candidate.tenant_id === tenantId) {
            candidates.push(candidate);
          }
        }
      }
      for (const account of accounts) {
        // Per-account model gate: a vendor key can belong to a group that
        // serves a different model set, and the upstream answers a model from
        // another group with a 404. An empty catalog means "never synced" and
        // stays eligible, so accounts that predate per-key discovery keep the
        // provider-wide behavior.
        const knownModels = accountModelIds.get(account.id)!;
        const bypassAccountCatalogGate = model.source === "manual" || model.source === "builtin";
        if (!bypassAccountCatalogGate && knownModels.size > 0 && !knownModels.has(model.modelId)) continue;
        const rowTenantId = account.tenantId ?? providerTenantId;
        if (
          rowTenantId !== null &&
          disabledModelKeys.has(
            `${rowTenantId}:${model.providerId}:${model.modelId}:${model.endpointPath}`,
          )
        ) {
          continue;
        }
        const boundPool =
          account.networkPoolId === null ? undefined : resolveBoundPool(account.networkPoolId, rowTenantId);
        /**
         * The account's egress mode, decided once.
         *
         * Exactly one of the three applies, and the order is the precedence:
         * an explicit binding, then the per-account direct override, then the
         * tenant's provider-wide pool group. Deciding it in one place keeps the
         * resolution and the candidate fields from disagreeing — a second
         * `!account.bypassProxy` guard around the group lookup would be dead
         * weight, because the direct arm below already refuses every group.
         */
        const egress: "bound" | "direct" | "group" =
          account.networkPoolId !== null ? "bound" : account.bypassProxy ? "direct" : "group";
        // Only the group mode consults the provider-wide pools; the other two
        // never do, which is what keeps a direct account from being handed the
        // tenant's pool list.
        const networkPools =
          egress === "group" ? resolveNetworkPools(model.providerId, rowTenantId) : undefined;
        const candidate: RouteCandidateWithHealth = {
          provider_id: model.providerId,
          model_id: model.modelId,
          wire_family: model.wireFamily as WireFamily,
          endpoint: model.endpointPath,
          capability_profile: capabilityProfile,
          tenant_id: rowTenantId,
          provider_account_id: account.id,
          vendor_session_id: account.vendorSessionId,
          vendor_key_id: account.vendorKeyId,
          vendor_group_id: account.vendorGroupId,
          vendor_session_valid: account.vendorSessionId != null && account.tenantId != null &&
            vendorSessionTenants.get(account.vendorSessionId) === account.tenantId,
          account_model_known: knownModels.has(model.modelId),
          is_primary: account.isPrimary,
          ...(account.label ? { provider_account_label: account.label } : {}),
          // Per-account concurrency ceiling: account value wins, else the
          // provider routing panel's `maxInflight`; empty = unlimited.
          ...(() => {
            const resolved = resolveMaxInflight(model.providerId, rowTenantId, account.maxInflight);
            return resolved === undefined ? {} : { max_inflight: resolved };
          })(),
          // A bound pool is carried as the single eligible pool, so the
          // selector's cooldown and capacity handling still applies — but it
          // is not optional. When the binding cannot be honored the account is
          // unroutable; `network_pool_required` makes that a routing failure
          // rather than a silent direct dial, and `health_status` keeps the
          // account out of the plan so a sibling account can serve instead.
          ...(egress === "bound"
            ? {
                ...(boundPool
                  ? {
                      network_pool_ids: [boundPool.id],
                      network_pool_required: true,
                      network_pool_limits: { [boundPool.id]: boundPool.maxInflight },
                      network_pool_weights: { [boundPool.id]: boundPool.weight },
                    }
                  : { health_status: "disabled" as const }),
              }
            : egress === "direct"
              ? { network_pool_direct: true as const }
              : networkPools
                ? {
                    network_pool_required: true,
                    network_pool_ids: networkPools.ids,
                    network_pool_limits: networkPools.limits,
                    network_pool_weights: networkPools.weights,
                    ...(networkPools.routing ? { network_pool_routing: networkPools.routing } : {}),
                  }
                : {}),
          ...withSystemPrompt(account.systemPrompt ?? resolveSystemPrompt(model.providerId, rowTenantId)),
        };
        if (account.status === "cooldown") {
          // Expired cooldowns read as healthy here without a fire-and-forget
          // write: AccountHealthSweeper materializes the recovery every 30s,
          // so the builder stays a pure read (no UPDATE racing the request).
          // The deadline travels with the candidate so a snapshot cached
          // before it passes cannot keep excluding the account afterwards.
          const deadline = account.cooldownUntil?.getTime();
          if (deadline !== undefined && Number.isFinite(deadline) && deadline > Date.now()) {
            candidate.health_status = "cooldown";
            candidate.cooldown_until = deadline;
          }
        } else if (account.status === "degraded") {
          // Degraded is a terminal routing exclusion until an explicit
          // success/recovery transition changes the persisted account status.
          candidate.health_status = "unhealthy";
        }

        // Per-model cooldown: an account may be healthy globally but cooling down
        // for a specific model. A non-expired entry marks the candidate as
        // cooling down without affecting the account's overall status.
        const modelCooldowns = account.modelCooldowns as Record<string, string> | null;
        const modelCooldownUntil = modelCooldowns?.[model.modelId];
        const modelDeadline =
          typeof modelCooldownUntil === "string" ? Date.parse(modelCooldownUntil) : Number.NaN;
        if (Number.isFinite(modelDeadline) && modelDeadline > Date.now()) {
          candidate.health_status = "cooldown";
          candidate.cooldown_until =
            candidate.cooldown_until === undefined
              ? modelDeadline
              : Math.max(candidate.cooldown_until, modelDeadline);
        }
        // Disabled is terminal even when stale model cooldown metadata remains.
        if (account.status === "disabled") candidate.health_status = "disabled";
        if (tenantId === undefined || candidate.tenant_id === null || candidate.tenant_id === tenantId) {
          (account.status === "disabled" ? unavailableCandidates : candidates).push(candidate);
        }
      }
    }

    const aliases: Record<string, Record<string, string>> = {};
    const cliAliases: Record<string, Record<string, string>> = {};
    for (const row of aliasRows) {
      if (tenantId === undefined || row.tenantId === tenantId) {
        (aliases[row.tenantId] ??= {})[row.alias] = row.targetModel;
      }
    }
    // CLI-tool mappings stay separate from tenant model aliases. The request
    // preparer enables them only for API keys carrying routing:cli_mapping.
    for (const row of cliMappingRows) {
      if (!row.enabled) continue;
      if (tenantId === undefined || row.tenantId === tenantId) {
        const aliasBucket = (cliAliases[row.tenantId] ??= {});
        for (const sourceKey of cliMappingSourceKeys(row.toolId, row.sourceModel)) {
          aliasBucket[sourceKey] = row.targetModel;
        }
      }
    }
    const combos: Record<string, Record<string, ComboDefinition>> = {};
    for (const row of comboRows) {
      if (tenantId === undefined || row.tenantId === tenantId) {
        (combos[row.tenantId] ??= {})[row.name] = { members: row.members, strategy: row.strategy };
      }
    }

    const routingMap: ProviderRoutingMap | undefined =
      Object.keys(providerRouting).length > 0 ? (providerRouting as ProviderRoutingMap) : undefined;

    return {
      candidates,
      ...(unavailableCandidates.length > 0 ? { unavailable_candidates: unavailableCandidates } : {}),
      aliases,
      cli_aliases: cliAliases,
      combos,
      ...(routingMap ? { providerRouting: routingMap } : {}),
      ...(Object.keys(poolRouting).length > 0 ? { poolRouting } : {}),
    };
  }
}

/**
 * Builds a `SnapshotBuilder` reading the live catalog from `db`.
 *
 * `tenantId` narrows the build to one tenant's view (`poolRouting`, aliases,
 * combos, and the credential-less candidates below); production builds the
 * global snapshot, where every tenant's pooled candidates are emitted beside
 * the unpooled fallback, and `acquirePoolSlot` refuses the fallback for a
 * request whose plan also carries a pooled candidate.
 */
export function createDatabaseSnapshotBuilder(
  db: LianRouterDatabase,
  tenantId?: string,
): SnapshotBuilder {
  const repository = new RouteCatalogRepository(db);
  return () => repository.loadRouteCatalogSnapshot(tenantId);
}

