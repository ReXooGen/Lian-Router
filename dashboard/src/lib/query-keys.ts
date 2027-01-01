/**
 * Centralized query-key factory for every dashboard server-state resource.
 *
 * Keys are readonly tuples so query readers and mutation invalidations share one
 * authority. Feature code must not create inline TanStack Query keys.
 */
export const queryKeys = {
  session: {
    current: ["console", "session"] as const,
  },
  notifications: {
    all: ["console", "notifications"] as const,
    feed: (userId: string) => ["console", "notifications", userId] as const,
  },
  system: {
    health: ["console", "system", "health"] as const,
    usage: ["console", "system", "usage"] as const,
    usageByPeriod: (period: string) => ["console", "system", "usage", period] as const,
  },
  usageAnalytics: {
    summary: (period: string) => ["console", "usage", "summary", period] as const,
    chart: (period: string) => ["console", "usage", "chart", period] as const,
    by: (period: string, dimension: string) => ["console", "usage", "by", period, dimension] as const,
    requests: (
      period: string,
      limit: number,
      httpStatus?: number | null,
      shared?: boolean,
      parentKeyId = "",
      childKeyId = "",
    ) =>
      [
        "console",
        "usage",
        "requests",
        period,
        limit,
        httpStatus ?? "all",
        shared ?? "any",
        parentKeyId,
        childKeyId,
      ] as const,
    requestDetail: (requestId: string) => ["console", "usage", "requests", requestId] as const,
  },
  modelBans: {
    all: ["console", "model-bans"] as const,
  },
  shareBlocks: {
    all: ["console", "share-blocks"] as const,
  },
  generation: {
    catalog: ["console", "generation", "catalog"] as const,
    imageTask: (providerId: string, taskId: string) =>
      ["console", "generation", "images", providerId, taskId] as const,
    videoTask: (providerId: string, taskId: string) =>
      ["console", "generation", "videos", providerId, taskId] as const,
  },
  promptInjection: {
    all: ["console", "prompt-injection"] as const,
    preview: (keyId: string | null, model: string) =>
      ["console", "prompt-injection", "preview", keyId ?? "", model] as const,
  },
  providers: {
    all: ["console", "providers"] as const,
    /**
     * Deliberately outside the `providers` prefix. `detail(id)` builds
     * `["console","providers",id]`, so any provider whose id happened to be
     * "identity-versions" would share a cache entry with this route's data and
     * render a version map where a provider row belongs.
     */
    identityVersions: ["console", "identity-versions"] as const,
    detail: (providerId: string) => ["console", "providers", providerId] as const,
    models: (providerId: string | undefined) =>
      ["console", "providers", providerId, "models"] as const,
    modelGroups: (providerId: string | undefined) =>
      ["console", "providers", providerId, "model-groups"] as const,
    flatAll: ["console", "providers", "models-flat-all"] as const,
    accounts: (providerId: string | undefined) =>
      ["console", "providers", providerId, "accounts"] as const,    autoClawCaptcha: () => ["console", "providers", "autoclaw", "captcha"] as const,
    routing: (providerId: string | undefined) =>
      ["console", "providers", providerId, "routing"] as const,
    claims: (accountId: string | undefined) =>
      ["console", "providers", "accounts", accountId, "claims"] as const,
    claimVerification: (accountId: string | undefined) =>
      ["console", "providers", "accounts", accountId, "claims", "verification"] as const,
    healthEvents: (providerId: string | undefined, accountId: string | undefined) =>
      [
        "console",
        "providers",
        providerId,
        "accounts",
        accountId,
        "health-events",
      ] as const,
  },
  zx: {
    balance: ["console", "quota", "zx", "balance"] as const,
    sessions: ["console", "quota", "zx", "sessions"] as const,
    autoClaim: ["console", "quota", "zx", "auto-claim"] as const,
    loginCapabilities: ["console", "quota", "zx", "login-capabilities"] as const,
    loginFlow: (flowId: string) => ["console", "quota", "zx", "login-flow", flowId] as const,
    renewFlow: (flowId: string) => ["console", "quota", "zx", "renew-flow", flowId] as const,
  },
  modelRouting: {
    all: ["console", "model-routing"] as const,
    aliases: ["console", "model-routing", "aliases"] as const,
    combos: ["console", "model-routing", "combos"] as const,
  },
  network: {
    pools: ["console", "network", "pools"] as const,
    poolStrategy: ["console", "network", "pool-strategy"] as const,
  },
  apiKeys: {
    all: ["console", "api-keys"] as const,
    accountOptionsAll: ["console", "api-keys", "account-options"] as const,
    accountOptions: (keyId?: string, providerIds: readonly string[] = []) =>
      ["console", "api-keys", "account-options", keyId ?? "create", [...new Set(providerIds)].sort()] as const,
    sharedKeys: (keyId: string) => ["console", "api-keys", keyId, "shared-keys"] as const,
    sharedKeyActivity: (parentKeyId: string, childKeyId: string) =>
      ["console", "api-keys", parentKeyId, "shared-keys", childKeyId, "activity"] as const,
  },
  settings: {

    runtime: ["console", "settings", "runtime"] as const,
  },
  capabilities: {
    current: ["console", "capabilities"] as const,
  },
  remoteSupport: {
    status: ["console", "remote-support"] as const,
  },
  update: {
    status: ["console", "update", "status"] as const,
  },
  cliTools: {
    registry: ["console", "cli-tools", "registry"] as const,
    statuses: ["console", "cli-tools", "statuses"] as const,
    mappings: (toolId: string) => ["console", "cli-tools", toolId, "mappings"] as const,
  },
  audit: {
    list: (filters: { action?: string; actor?: string; cursor?: string; limit?: number }) =>
      ["console", "audit", "list", filters] as const,
  },
  automation: {
    all: ["console", "automation"] as const,
    // Status is part of the key because the server filters the list; each
    // filter gets its own cache entry instead of overwriting the last one.
    reportAccounts: (providerId: string, status: string) =>
      ["console", "automation", "report", "accounts", providerId, status] as const,
    // Prefix for invalidating every filtered account list at once.
    reportAccountsAll: (providerId: string) =>
      ["console", "automation", "report", "accounts", providerId] as const,
    reportSchedule: (providerId: string) =>
      ["console", "automation", "report", "schedule", providerId] as const,
    appealAccounts: (providerId: string, status: string) =>
      ["console", "automation", "appeal", "accounts", providerId, status] as const,
    appealAccountsAll: (providerId: string) =>
      ["console", "automation", "appeal", "accounts", providerId] as const,
  },
  quota: {
    all: ["console", "quota"] as const,
    account: (accountId: string) => ["console", "quota", "account", accountId] as const,
    resets: (accountId: string) => ["console", "quota", "account", accountId, "resets"] as const,
    credits: (accountId: string) => ["console", "quota", "account", accountId, "credits"] as const,
    buddyBalance: (accountId: string) => ["console", "quota", "account", accountId, "buddy-balance"] as const,
    creditsHistory: (accountId: string, direction: string) =>
      ["console", "quota", "account", accountId, "credits", direction] as const,
    creditsExpiring: (accountId: string) =>
      ["console", "quota", "account", accountId, "credits-expiring"] as const,
    xingchiBalance: () => ["console", "quota", "xingchi-balance"] as const,
    xingchiAccountStats: (email: string) =>
      ["console", "quota", "xingchi-account-stats", email] as const,
    xingchiAutoClaim: () => ["console", "quota", "xingchi-auto-claim"] as const,
    xingchiLinkOptions: () => ["console", "quota", "xingchi-account-link"] as const,
    xingchiVendorSessions: () => ["console", "quota", "xingchi-vendor-sessions"] as const,
    freepiCatalog: () => ["console", "quota", "freepi-catalog"] as const,
    freepiSessions: () => ["console", "quota", "freepi-sessions"] as const,
    freepiAllowance: (sessionId: string) =>
      ["console", "quota", "freepi-allowance", sessionId] as const,
    xingchiVendorKeys: (sessionId: string) => ["console", "quota", "xingchi-vendor-sessions", sessionId, "keys"] as const,
    xingchiKeyCreationCapabilities: () =>
      ["console", "quota", "xingchi-key-creation-capabilities"] as const,
    xingchiKeyCreationFlow: (flowId: string) =>
      ["console", "quota", "xingchi-key-creation-flow", flowId] as const,
    xingchiKeyCreationOptions: (flowId: string) =>
      ["console", "quota", "xingchi-key-creation-flow", flowId, "options"] as const,
  },
  studio: {
    sessions: ["console", "studio", "sessions"] as const,
    session: (sessionId: string) => ["console", "studio", "sessions", sessionId] as const,
  },
} as const;
