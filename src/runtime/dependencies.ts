
import { assertPoolFitsServerCapacity, ensureMigrated, getDb, poolMaxFromEnv } from "../persistence/postgres";
import type { LianRouterDatabase } from "../persistence/postgres";
import { getRedis } from "../persistence/redis";
import type { RedisClient } from "../persistence/redis";
import { seedBundledProviders, registerByokProviders, liveProviderUpstreamHosts, bundledModelCatalog } from "../providers/operations/provider-catalog-service";
import { startIdentityVersionRefresh, warmIdentityVersions } from "../providers/operations/client-versions";
import type { BundledProviderCatalog } from "../providers/operations/provider-catalog-service";
import { createDefaultProviderRegistry } from "../providers/default-registry";
import { OAuthRefreshService, loadDueOAuthAccounts } from "../providers/authentication/oauth-refresh-service";
import type { OAuthTokenRefresher } from "../providers/authentication/oauth-refresh-service";
import { oauthRefreshSweep } from "../workers/oauth-refresh-worker";
import { seedBundledModels } from "../providers/operations/provider-catalog-seeder";
import { ConsoleCredentialService } from "../console/auth/service";
import { reconcileConsolePasswordUser, resolveConsolePasswordGate } from "../console/auth/password-gate";
import { createDatabaseSnapshotBuilder } from "../transport/routing/route-catalog";
import { InMemoryRouteSnapshotService } from "../transport/routing/route-model";
import { RedisAdmissionController, RoutingEngine } from "../transport/routing/router";
import { ApiKeyAdmissionService, InMemoryAdmissionCounterStore, RedisAdmissionCounterStore, sweepLeases } from "../security/admission";
import { InMemoryIpAbuseStore, IpAbuseProtectionService, RedisIpAbuseStore } from "../security/abuse";
import {
  InMemoryModelAbuseStore,
  ModelStrikeService,
  RedisModelAbuseStore,
} from "../security/model-abuse";
import { checkReadiness, resolveRedisMode } from "../persistence/readiness";
import { ProxyRequestPreparer } from "../transport/request/preparer";
import { createProbeDispatcher } from "../providers/discovery/probe-dispatch";
import type { ProbeDispatchFn } from "../providers/discovery/probe-dispatch";
import { DrizzleNetworkPoolLoader } from "../network/pool/loader";
import {
  PoolAgentResolver,
  ValidatedNetworkBindingFactory,
} from "../network/pool/resolver";
import { NetworkPoolSelector } from "../network/pool/selector";
import { ScheduledTaskRegistry } from "../workers/tasks";
import { quotaRefreshSweep } from "../workers/quota-refresh-worker";
import { registerXingchiAutoClaimTask } from "../workers/xingchi-auto-claim";
import { registerZxAutoClaimTask } from "../workers/zx-auto-claim";
import { registerZxCookieHealthTask } from "../workers/zx-cookie-health";
import { createAccountSecretResolver } from "../providers/operations/provider-credential-service";
import { quotaCacheSize } from "../console/quota/quota-cache";
import { preferencesReaderFor } from "../transport/dispatch/attempt-finalize";
import { sweepExpiredCooldowns } from "../providers/operations/account-health-service";
import { DrizzleTelemetryStore } from "../persistence/telemetry-store";
import { TelemetryPayloadCapture } from "../observability/payload-capture";
import { sweepExpiredPoolCooldowns } from "../network/pool-health-machine";
import { TelemetryBatchBuffer } from "../observability/telemetry-buffer";
import { RuntimeMetricsSampler } from "../observability/runtime-metrics";
import {
  resolveIpRateLimit,
  resolveSsrfPolicy,
  resolveTelemetryRetentionDays,
  resolveTrustedProxyBoundary,
} from "../config";
import type { TrustedProxyBoundary } from "../config";
import type { ProviderAdapter, ProviderRegistry } from "../providers/provider-registry";
import type { ByokUpstreamHost } from "../providers/operations/provider-catalog-service";
import type { ReadinessCheckResult } from "../persistence/readiness";
import { eq, sql } from "drizzle-orm";
import { apiKeys } from "../persistence/schema";
import { log } from "../observability/logger";
import { refreshClineClientVersion } from "../providers/operations/client-versions";


export interface ProductionDeps {
  db: LianRouterDatabase;
  redis: RedisClient | undefined;
  snapshotService: InMemoryRouteSnapshotService;
  /** On-demand adapter resolution keeps heavy providers out of the boot path. */
  resolveProviderAdapter: (providerId: string) => Promise<ProviderAdapter | undefined>;
  bundledModelCatalog: BundledProviderCatalog;
  /** Live lookup of a provider's SSRF-validated upstream host. */
  byokUpstreamHosts: { readonly get: (providerId: string) => ByokUpstreamHost | undefined };
  proxyPreparer: ProxyRequestPreparer;
  networkBindingFactory: ValidatedNetworkBindingFactory;
  ipAbuseProtection: IpAbuseProtectionService;
  modelStrikes: ModelStrikeService;
  readiness: () => Promise<ReadinessCheckResult>;
  scheduledTasks: ScheduledTaskRegistry;
  poolAgentResolver: PoolAgentResolver;
  poolSelector: NetworkPoolSelector;
  telemetryBuffer: TelemetryBatchBuffer;
  trustedProxyBoundary: TrustedProxyBoundary;
  providerRegistry: ProviderRegistry;
  resolveOAuthRefresher: (providerId: string) => Promise<OAuthTokenRefresher | undefined>;
  oauthRefreshService: OAuthRefreshService;
  admissionService: ApiKeyAdmissionService;
  /**
   * The paid probe path, bound once at composition: a real completion through
   * the shared lease layer, so an opted-in console probe reproduces live
   * traffic's routing and egress refusals instead of a bespoke fetch.
   */
  probeDispatcher: ProbeDispatchFn;
}

export async function buildProductionDeps(): Promise<ProductionDeps> {
  const db = getDb();
  const redisMode = resolveRedisMode();
  // Three modes, three different answers to "where does coordination state
  // live": a server (`normal`), this process (`embedded`), or per-consumer
  // in-memory stores (`single_instance_local`, which has no client at all and
  // therefore does not mount the console).
  const redis = redisMode === "single_instance_local" ? undefined : getRedis();
  const ssrfPolicy = resolveSsrfPolicy();
  await ensureMigrated();
  await assertPoolFitsServerCapacity(poolMaxFromEnv());
  await seedBundledProviders(db);
  const registry = createDefaultProviderRegistry();
  // Live view, not a snapshot: custom providers registered after boot (or
  // edited from the console) must resolve their SSRF binding immediately.
  const byokUpstreamHosts = liveProviderUpstreamHosts(registry);
  // Fill the identity-version cache before the listener opens: the preset
  // resolvers are synchronous by design (a dispatch must never wait on a
  // registry), so without this the first request after every restart advertises
  // the pinned fallback while the real release sits one fetch away. Best-effort
  // and bounded — `warmIdentityVersions` never throws and the fallback is a
  // working answer, so an offline deploy boots unchanged.
  await warmIdentityVersions();
  // Then keep it current for the life of the process: the presets read the
  // cache synchronously, so nothing else would ever move them again.
  startIdentityVersionRefresh();
  await registerByokProviders(registry, db, ssrfPolicy);
  const bundledCatalog = await bundledModelCatalog(registry);
  await seedBundledModels(db, bundledCatalog.modelsByProvider, registry);
  // Single-password console mode owns its account row. Provisioning it here —
  // before the listener accepts a login — means the row a login reads can never
  // be missing on a fresh database, and a rotated environment password is
  // applied before anyone can try the old one.
  await reconcileConsolePasswordUser(db, new ConsoleCredentialService(), resolveConsolePasswordGate());
  const snapshotService = new InMemoryRouteSnapshotService(
    createDatabaseSnapshotBuilder(db),
  );
  const routingEngine = new RoutingEngine(
    redis ? new RedisAdmissionController(redis) : undefined,
  );
  const admissionStore = redis
    ? new RedisAdmissionCounterStore(redis)
    : new InMemoryAdmissionCounterStore();
  const admissionService = new ApiKeyAdmissionService(
    admissionStore,
    undefined,
    // The per-tenant concurrency cap is a `console_settings` preference, read
    // on every admitted request. Reading it directly cost one Postgres round
    // trip per request (multiplied by each failover candidate); the shared
    // revision-keyed reader answers from memory and converges the moment an
    // operator saves, because `DrizzleRuntimeSettingsStore.update` bumps the
    // revision every cached key embeds.
    (tenantId) =>
      preferencesReaderFor(db)
        .readPreferences(tenantId)
        .then((prefs) => prefs?.tenantConcurrencyLimit ?? null),
    async ({ apiKeyId, delta }) => {
      // Persist reconciled lifetime token consumption so budgets survive a
      // Redis flush. Uses an incremental UPDATE (COALESCE) so concurrent
      // reconciliations compose additively.
      if (!Number.isFinite(delta) || delta <= 0) return;
      await db
        .update(apiKeys)
        .set({
          lifetimeTokensConsumed: sql`COALESCE(${apiKeys.lifetimeTokensConsumed}, 0) + ${delta}`,
        })
        .where(eq(apiKeys.id, apiKeyId));
    },
  );
  const ipStore = redis
    ? new RedisIpAbuseStore(redis)
    : new InMemoryIpAbuseStore();
  const ipAbuseProtection = new IpAbuseProtectionService(ipStore, undefined, {
    maxRequestsPerWindow: resolveIpRateLimit(),
  });
  // Model-abuse strikes ride the same Redis client as admission, so a
  // multi-instance deployment shares one ban index instead of banning per
  // process. Redis-less mode falls back to the in-memory store, matching the
  // abuse layer: escalation still works, it just does not span processes.
  const modelStrikes = new ModelStrikeService(
    redis ? new RedisModelAbuseStore(redis) : new InMemoryModelAbuseStore(),
  );
  const readiness = () => checkReadiness(db, redis, redisMode);
  const scheduledTasks = new ScheduledTaskRegistry();
  if (redis) {
    scheduledTasks.register({
      name: "lease-sweep",
      intervalMs: 30_000,
      run: () => sweepLeases(redis),
    });
  }
  scheduledTasks.register({
    name: "account-health-sweep",
    intervalMs: 30_000,
    run: async () => {
      const recovered = await sweepExpiredCooldowns(db);
      const poolRecovered = await sweepExpiredPoolCooldowns(db);
      if (recovered > 0 || poolRecovered > 0) await snapshotService.invalidate();
    },
  });
  const payloadCapture = new TelemetryPayloadCapture(db);
  const telemetryStore = new DrizzleTelemetryStore(db);
  scheduledTasks.register({
    name: "telemetry-payload-cleanup",
    intervalMs: 15 * 60_000,
    run: () => payloadCapture.cleanupExpired(),
  });
  scheduledTasks.register({
    name: "telemetry-retention",
    intervalMs: 6 * 60 * 60_000,
    run: () =>
      telemetryStore.pruneTelemetry(
        new Date(Date.now() - resolveTelemetryRetentionDays() * 24 * 60 * 60_000),
      ),
  });
  const telemetryBuffer = new TelemetryBatchBuffer(db);
  const poolSelector = new NetworkPoolSelector(redis);
  const poolAgentResolver = new PoolAgentResolver(
    new DrizzleNetworkPoolLoader(db),
    { ssrfPolicy, db },
  );
  const networkBindingFactory = new ValidatedNetworkBindingFactory(
    ssrfPolicy,
    undefined,
    poolAgentResolver,
  );
  // Runtime gauges (memory + bounded-collection sizes) sampled on the shared
  // maintenance cadence. The sampler reads live sizes through closures so the
  // observability layer never holds direct references to routing/pool state.
  const runtimeMetricsSampler = new RuntimeMetricsSampler({
    routingRoundRobinEntries: () => routingEngine.roundRobinEntries(),
    poolAgentEntries: () => poolAgentResolver.agentCount(),
    ipAbuseKeys: () => (ipStore instanceof InMemoryIpAbuseStore ? ipStore.keyCount() : 0),
    quotaCacheEntries: () => quotaCacheSize(),
  });
  scheduledTasks.register({
    name: "runtime-metrics",
    intervalMs: 10_000,
    run: () => runtimeMetricsSampler.sample(),
  });
  const oauthRefreshService = new OAuthRefreshService(db);
  scheduledTasks.register({
    name: "oauth-refresh-sweep",
    intervalMs: 60_000,
    run: () =>
      oauthRefreshSweep({
        loadDueAccounts: () => loadDueOAuthAccounts(db),
        refreshService: oauthRefreshService,
        resolveRefresher: (providerId) => registry.resolveRefresher(providerId),
        onAccountError: (accountId, providerId, error) => {
          log.error(
            `[oauth-refresh] account=${accountId} provider=${providerId} failed:`,
            error as Error,
          );
        },
      }),
  });

  // Keeps every account's cached quota warm so opening the Quota page is a
  // cache read. Without this the only refreshes are user-triggered, so the
  // first open after an expiry always blocks on the provider. The quota cache
  // is Redis-backed, and the console itself requires Redis, so the sweep only
  // registers where the console can run at all.
  if (redis) {
    const quotaResolveCredential = createAccountSecretResolver({
      db,
      resolveRefresher: (providerId) => registry.resolveRefresher(providerId),
      refreshService: oauthRefreshService,
    });
    // Keeps every account's cached quota warm so opening the Quota page is a
    // cache read. Without this the only refreshes are user-triggered, so the
    // first open after an expiry always blocks on the provider. The quota cache
    // is Redis-backed, and the console itself requires Redis, so the sweep only
    // registers where the console can run at all.
    //
    // It also carries the daily check-in ride-along: each account refreshed
    // here gets its once-per-day WorkBuddy/CodeBuddy credit grant claimed in
    // the same pass (one attempt per account per day, guarded by a Redis day
    // marker), so no second timer duplicates the credential resolution.
    scheduledTasks.register({
      name: "quota-refresh-sweep",
      intervalMs: 60_000,
      run: () =>
        quotaRefreshSweep({
          db,
          redis,
          providerRegistry: registry,
          resolveCredential: quotaResolveCredential,
          // Per-account lines and the pass summary are emitted by the sweep
          // itself at `info` level, so they survive the production LOG_LEVEL.
          // `onTick` is left for tests.
        }),
    });
  }
  // Opt-in daily xingchi check-in. It needs no Redis (the state is one
  // console_settings flag plus the host-written balance snapshot), so it
  // registers outside the console block and keeps working on a Redis-less
  // deployment that still has accounts configured.
  registerXingchiAutoClaimTask(scheduledTasks, db);
  registerZxAutoClaimTask(scheduledTasks, db);
  // Stored 12ZX web cookies die silently; this sweep labels them expired before
  // an operator discovers it by failing a points conversion.
  registerZxCookieHealthTask(scheduledTasks, db);
  // The scheduled tasks are registered here but started by the caller once the
  // listener is actually serving (`main.ts`). Starting them inside this builder
  // would let the first tick — the lease sweep, the health sweep — run against
  // a process that has not begun accepting traffic yet.
  // Warm the Cline version cache *after* the listener can serve traffic. The
  // resolvers are TTL-cached and each dispatch path awaits its own `ensure()`,
  // so discovery here is a pure optimization: awaiting it during boot used to
  // block the listener for up to the 4s fetch timeout on a blackholed network,
  // while the pinned fallback was already serving requests correctly.
  refreshClineClientVersion();
  // The probe's paid path is bound here, not inside the catalog store: it needs
  // the same routing engine, snapshot service, and validated binding factory
  // live dispatch uses, and the console must not construct a second copy.
  const proxyPreparer = new ProxyRequestPreparer({
    snapshotService,
    routingEngine,
    admissionService,
  });
  return {
    db,
    redis,
    snapshotService,
    resolveProviderAdapter: (providerId) => registry.resolve(providerId),
    bundledModelCatalog: bundledCatalog,
    byokUpstreamHosts,
    proxyPreparer,
    networkBindingFactory,
    ipAbuseProtection,
    modelStrikes,
    readiness,
    scheduledTasks,
    poolAgentResolver,
    telemetryBuffer,
    poolSelector,
    admissionService,
    probeDispatcher: createProbeDispatcher({
      planner: proxyPreparer,
      networkBindingFactory,
      poolSelector,
      db,
    }),
    trustedProxyBoundary: resolveTrustedProxyBoundary(),
    providerRegistry: registry,
    resolveOAuthRefresher: (providerId) => registry.resolveRefresher(providerId),
    oauthRefreshService,
  };
}
