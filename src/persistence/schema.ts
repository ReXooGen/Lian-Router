/** Canonical Drizzle schema: every persistence table, enum, index, and shared type. */
import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, customType, index, integer, jsonb, numeric, pgEnum, pgTable,
  primaryKey, text, timestamp, uniqueIndex, uuid, type AnyPgColumn,
} from "drizzle-orm/pg-core";

// Exactly id, name, status, created_at — no status enum/default or extra
// lifecycle column.
export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  status: text("status").notNull(),
  // Intentionally inline (not createdAtColumn()): this root table is imported
  // by the helpers below sharing the helper here would make a use-before-define.
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Tenant = typeof tenants.$inferSelect;

// Canonical tenant/timestamp column definitions shared by every table.

export function tenantRefNullable() {
  return uuid("tenant_id").references(() => tenants.id, { onDelete: "cascade" });
}

export function tenantRefRequired() {
  return uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "cascade" });
}

export function tenantRefPrimaryKey() {
  return uuid("tenant_id")
    .primaryKey()
    .references(() => tenants.id, { onDelete: "cascade" });
}

export function tenantCascadeSetNull() {
  return uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" });
}

export function createdAtColumn() {
  return timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
}

export function updatedAtColumn() {
  return timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
}

export function timestampColumns() {
  return { createdAt: createdAtColumn(), updatedAt: updatedAtColumn() };
}

/**
 * `bytea` column for encrypted credential ciphertext (application-layer
 * envelope encryption: the ciphertext stored here is opaque to the
 * database). Drizzle's pg-core does not ship a first-class `bytea`
 * builder, so this is the documented `customType` escape hatch (the same
 * DDL-shape escape-hatch principle applied to column-type gaps in the
 * ORM's builder).
 */
export const bytea = customType<{ data: Buffer }>({
  dataType() {
    return "bytea";
  },
});

// Shared four-state health machine for provider_accounts and network_pools —
// the account state machine is reused for network pools rather than
// inventing a second one.
export const healthStatus = pgEnum("health_status", ["active", "degraded", "cooldown", "disabled"]);

export const credentialKind = pgEnum("credential_kind", ["api_key", "oauth", "none"]);

// Shared wire-family domain used by providers.wire_family_default and
// models.wire_family.
export const wireFamily = pgEnum("wire_family", ["chat", "responses", "messages", "embeddings", "native"]);

export const networkPoolKind = pgEnum("network_pool_kind", ["http", "socks5"]);

//  health_events.entity_kind — distinguishes which owning
// table entity_id/account_id/network_pool_id references.
export const healthEntityKind = pgEnum("health_entity_kind", ["account", "pool"]);

export const telemetrySourceSurface = pgEnum("telemetry_source_surface", [
  "chat",
  "responses",
  "messages",
  "completion",
  "embeddings",
]);

export const telemetryStatus = pgEnum("telemetry_status", [
  "completed",
  "failed",
  "cancelled",
  "truncated",
]);

// The id matches the seven canonical builtin IDs (openai, anthropic, claude,
// codex, opencodezen, ollamacloud, cerebras) or a custom/BYOK slug
// rejected at the identity boundary when it collides case-insensitively with
// a reserved ID — that rejection is application-layer, not a DB constraint
// here. `capability_profile` carries the native JSONB/GIN index. `tenant_id`
// null means the provider is global/built-in, matching the same convention
// as `provider_accounts.tenant_id`; populated means tenant-owned/BYOK.
// `base_url`/`compatibility_profile` are BYOK-only: `compatibility_profile`
// carries HTTP dispatch config (extra headers/query params/streaming mode)
// and is intentionally a separate column from `capability_profile`, which
// drives routing capability flags — conflating the two would corrupt routing
// data with unrelated HTTP config.
export const providers = pgTable(
  "providers",
  {
    id: text("id").primaryKey(),
    tenantId: tenantRefNullable(),
    wireFamilyDefault: wireFamily("wire_family_default"),
    capabilityProfile: jsonb("capability_profile"),
    baseUrl: text("base_url"),
    compatibilityProfile: jsonb("compatibility_profile"),
    /** Operator's display name for custom/BYOK rows; null for bundled providers. */
    label: text("label"),
    enabled: boolean("enabled").notNull().default(true),
    // Builtin default `true` (most providers need a real credential). Only a
    // genuinely public/unauthenticated builtin (OpenCode Free) is seeded
    // `false`. When `false`, the snapshot builder emits a routable candidate
    // with zero `provider_accounts` rows instead of marking it `disabled` —
    // see `src/transport/routing/route-catalog.ts`.
    requiresAccount: boolean("requires_account").notNull().default(true),
  },
);

export type Provider = typeof providers.$inferSelect;

// Upstream account credentials plus the full health state machine.
// `tenant_id` null means the account is shared pool-wide; populated means
// tenant-owned/BYOK. Provider routing supplies the default concurrency
// ceiling and network-pool policy; `max_inflight` can override it per account.
export const xingchiVendorSessions = pgTable("xingchi_vendor_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: tenantRefRequired(),
  email: text("email").notNull(),
  accessCiphertext: bytea("access_ciphertext").notNull(),
  refreshCiphertext: bytea("refresh_ciphertext"),
  accessExpiresAt: timestamp("access_expires_at", { withTimezone: true }),
  connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("xingchi_vendor_sessions_tenant_email_uidx").on(table.tenantId, table.email),
]);

export type XingchiVendorSession = typeof xingchiVendorSessions.$inferSelect;

/**
 * Freepi dashboard session: the Clerk cookie bundle behind one linked identity.
 *
 * Separate from `xingchi_vendor_sessions` because the two vendors authenticate
 * differently — Freepi stores the whole cookie jar, not an OAuth token pair.
 * The bundle is encrypted; `last_read_at` records the last successful read, and
 * a bundle that stops answering reports `needs_login` rather than a stale
 * number.
 */
export const freepiVendorSessions = pgTable("freepi_vendor_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: tenantRefRequired(),
  email: text("email").notNull(),
  cookiesCiphertext: bytea("cookies_ciphertext").notNull(),
  referralCode: text("referral_code"),
  lastReadAt: timestamp("last_read_at", { withTimezone: true }),
  connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("freepi_vendor_sessions_tenant_email_uidx").on(table.tenantId, table.email),
]);

export type FreepiVendorSession = typeof freepiVendorSessions.$inferSelect;

export const zxVendorSessions = pgTable("zx_vendor_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: tenantRefRequired(),
  username: text("username").notNull(),
  email: text("email"),
  accessCiphertext: bytea("access_ciphertext").notNull(),
  webCookieCiphertext: bytea("web_cookie_ciphertext"),
  webUserId: text("web_user_id"),
  /** `unknown` until a probe runs; `expired` once www.12zx.net stops accepting the cookie. */
  webCookieState: text("web_cookie_state").notNull().default("unknown"),
  webCookieCheckedAt: timestamp("web_cookie_checked_at", { withTimezone: true }),
  connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("zx_vendor_sessions_tenant_username_uidx").on(table.tenantId, table.username),
]);
export type ZxVendorSession = typeof zxVendorSessions.$inferSelect;

export const providerAccounts = pgTable("provider_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  providerId: text("provider_id")
    .notNull()
    .references(() => providers.id, { onDelete: "cascade" }),
  tenantId: tenantRefNullable(),
  label: text("label").notNull(),
  /** Login email the vendor reports for OAuth accounts; null for API keys. */
  accountEmail: text("account_email"),
  /** Xingchi accounts selected for the preferred routing tier; siblings remain fallback. */
  isPrimary: boolean("is_primary").notNull().default(false),
  vendorSessionId: uuid("vendor_session_id").references(() => xingchiVendorSessions.id, { onDelete: "set null" }),
  zxVendorSessionId: uuid("zx_vendor_session_id").references(() => zxVendorSessions.id, { onDelete: "set null" }),
  /** Authoritative vendor identity, populated only by official create/import/refresh. */
  vendorKeyId: text("vendor_key_id"),
  vendorGroupId: text("vendor_group_id"),
  vendorGroupName: text("vendor_group_name"),
  credentialCiphertext: bytea("credential_ciphertext"),
  /**
   * HMAC fingerprint of the credential, never the plaintext secret. Nullable
   * for credential-less accounts and legacy rows without an identity.
   */
  credentialFingerprint: text("credential_fingerprint"),
  credentialKind: credentialKind("credential_kind").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),

  // Health state machine columns.
  status: healthStatus("status").notNull().default("active"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastError: text("last_error"),
  lastErrorCategory: text("last_error_category"),
  lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
  cooldownUntil: timestamp("cooldown_until", { withTimezone: true }),
  lastRecoveredAt: timestamp("last_recovered_at", { withTimezone: true }),
  modelCooldowns: jsonb("model_cooldowns").notNull().default({}),
  /**
   * The model ids this credential's vendor key can actually serve, as
   * `[{ modelId, endpointPath, wireFamily, syncedAt }]`.
   *
   * Per account, not per provider, because a vendor can sell several keys under
   * one login and each key belongs to a group that serves a different model
   * set. Routing uses this as an eligibility gate so a request is never dialed
   * on a key whose group does not carry the model. An **empty** array means
   * "never synced" and keeps the account eligible for every provider model, so
   * an upgrade does not silently take existing accounts out of rotation.
   */
  modelCatalog: jsonb("model_catalog").notNull().default([]),
  /**
   * Text prepended to every request this account serves, as a canonical
   * `system` part. Null inherits the provider-level prompt.
   *
   * Exists per account because an upstream gate can be credential-specific:
   * xingchi's Claude group refuses a request whose system prompt does not
   * identify as the Claude Code client, while its OpenAI group does not care.
   * A provider-wide prompt would corrupt the other group's requests.
   */
  systemPrompt: text("system_prompt"),
  /** Per-account ceiling; null inherits provider routing, whose null means unlimited. */
  maxInflight: integer("max_inflight"),
  /**
   * Proxy pool this account must egress through. `null` (the default) means
   * the account joins the tenant's provider-wide pool group, which is how
   * every account behaved before this column existed.
   *
   * Per account, not per provider, because egress identity is often the whole
   * reason an operator holds several accounts for one provider: a pool bound
   * here is that account's identity, and routing it through a different pool
   * would send the credential out from an address the upstream never saw it
   * from. Dispatch therefore treats a bound pool as mandatory — when it is
   * unavailable the account is skipped rather than dialed direct, since
   * falling back to the host address would expose exactly the IP the binding
   * exists to hide.
   *
   * `set null` on delete: removing a pool must not delete the accounts that
   * used it. They revert to the tenant pool group, which is a routing change
   * the operator can see, not data loss.
   */
  networkPoolId: uuid("network_pool_id").references(() => networkPools.id, {
    onDelete: "set null",
  }),
  /**
   * This account dials direct, ignoring the tenant's provider-wide pool group.
   *
   * The third egress mode, and the reason it is a separate column rather than a
   * sentinel in `network_pool_id`: a null pool id already means "join the tenant
   * group", so there was no way to express "no proxy" while pools exist for the
   * tenant. An operator who has imported a pool list still needs one account
   * that must leave from the host address — a provider that rejects the pool
   * range, or a credential whose upstream allowlist is the gateway IP.
   *
   * `provider_routing_settings.bypass_proxy` is the same concept one level up
   * (the provider-wide default for unbound accounts); this is the per-account
   * override, which is why it carries the same name.
   *
   * Mutually exclusive with `network_pool_id` by CHECK, because a row carrying
   * both states has no defined egress: the binding says "leave from this pool"
   * and this says "never use a pool". Dispatch would have to pick one and the
   * other would silently lose. The store clears the pool when this is set and
   * clears this when a pool is set, so the pair can never be ambiguous.
   */
  bypassProxy: boolean("bypass_proxy").notNull().default(false),
  },
  (table) => [
    uniqueIndex("provider_accounts_identity_uidx").on(
      table.providerId,
      sql`coalesce(${table.tenantId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      table.credentialFingerprint,
    ),
    index("provider_accounts_status_cooldown_idx").on(table.status, table.cooldownUntil),
    index("provider_accounts_provider_tenant_idx").on(table.providerId, table.tenantId),
    check(
      "provider_accounts_egress_exclusive_check",
      sql`NOT (${table.bypassProxy} AND ${table.networkPoolId} IS NOT NULL)`,
    ),
  ],
);


//  OAuth refresh token + cross-process lease, normalized out of
// `provider_accounts` into its own 1:0/1 table. The vast majority of
// provider accounts are `credentialKind: "api_key"`, for which these four
// columns stayed null forever on the shared row; splitting them here keeps
// the hot health-machine row narrow and isolates the fenced compare-and-swap
// lease traffic (`providers/auth/refresh-service.ts`) from unrelated
// account reads/writes.
export const providerOauthStates = pgTable("provider_oauth_states", {
  providerAccountId: uuid("provider_account_id")
    .primaryKey()
    .references(() => providerAccounts.id, { onDelete: "cascade" }),
  refreshCiphertext: bytea("refresh_ciphertext").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  // OAuth refresh lease: fenced compare-and-swap coordination so only one
  // process refreshes a given account's OAuth token at a time, and a losing
  // process reloads instead of clobbering a peer's fresher token.
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
});


// One row per (provider_id, model_id, route), with `endpoint_path`
// identifying the route — the same model through two providers, or through
// two routes of one provider, is two rows. `enabled` is a hard routing
// invariant read by ProviderCatalogService, not a display-only flag.
export const models = pgTable(
  "models",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    providerId: text("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    modelId: text("model_id").notNull(),
    wireFamily: wireFamily("wire_family").notNull(),
    endpointPath: text("endpoint_path").notNull(),
    contextLimit: integer("context_limit"),
    outputLimit: integer("output_limit"),
    modalities: jsonb("modalities"),
    reasoning: boolean("reasoning").notNull().default(false),
    toolCall: boolean("tool_call").notNull().default(false),
    webSearch: boolean("web_search").notNull().default(false),
    cost: jsonb("cost"),
    source: text("source"),
    sourceUpdatedAt: timestamp("source_updated_at", { withTimezone: true }),
    enabled: boolean("enabled").notNull().default(true),
  },
  (table) => [
    uniqueIndex("models_provider_model_route_uidx").on(
      table.providerId,
      table.modelId,
      table.endpointPath,
    ),
    index("models_provider_enabled_idx").on(table.providerId, table.enabled),
  ],
);

export type Model = typeof models.$inferSelect;

// Tenant-scoped suppression of a GLOBAL/built-in model. Tenants cannot mutate
// the shared `models` row (see `DrizzleProviderCatalogStore.setModelEnabled`),
// so a disable is recorded here and filtered out of that tenant's routing
// snapshot. Tenant-owned/BYOK models are still toggled directly on `models`.
export const tenantDisabledModels = pgTable(
  "tenant_disabled_models",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantRefRequired(),
    providerId: text("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    modelId: text("model_id").notNull(),
    endpointPath: text("endpoint_path").notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("tenant_disabled_models_tenant_provider_model_uidx").on(
      t.tenantId,
      t.providerId,
      t.modelId,
      t.endpointPath,
    ),
  ],
);


// Tenant-owned HTTP/HTTPS/SOCKS5 pools share the provider-account health state machine.
export const networkPools = pgTable("network_pools", {
  id: uuid("id").primaryKey().defaultRandom(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  kind: networkPoolKind("kind").notNull(),
  endpointConfig: jsonb("endpoint_config").notNull(),
  credentialCiphertext: bytea("credential_ciphertext"),
  maxInflight: integer("max_inflight"),
  /** Routing weight for weighted selection across the tenant pool group. */
  weight: integer("weight"),
  tenantId: tenantRefRequired(),

  status: healthStatus("status").notNull().default("active"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastLatencyMs: integer("last_latency_ms"),
  lastError: text("last_error"),
  lastErrorCategory: text("last_error_category"),
  lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
  cooldownUntil: timestamp("cooldown_until", { withTimezone: true }),
  lastRecoveredAt: timestamp("last_recovered_at", { withTimezone: true }),
  lastHealthCheckAt: timestamp("last_health_check_at", { withTimezone: true }),
  },
  (table) => [
    index("network_pools_tenant_id_idx").on(table.tenantId),
    index("network_pools_status_cooldown_idx").on(table.status, table.cooldownUntil),
  ],
);


// Account and network-pool health events share one table. The entity kind
// selects exactly one owner FK, and the CHECK constraint below preserves
// referential integrity for both variants.
export const healthEvents = pgTable(
  "health_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entityKind: healthEntityKind("entity_kind").notNull(),
    accountId: uuid("account_id").references(() => providerAccounts.id, { onDelete: "cascade" }),
    networkPoolId: uuid("network_pool_id").references(() => networkPools.id, {
      onDelete: "cascade",
    }),
    fromStatus: healthStatus("from_status"),
    toStatus: healthStatus("to_status").notNull(),
    reason: text("reason"),
    errorCategory: text("error_category"),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index("health_events_account_id_created_at_idx").on(table.accountId, table.createdAt),
    index("health_events_network_pool_id_created_at_idx").on(table.networkPoolId, table.createdAt),
    check(
      "health_events_entity_reference_check",
      sql`(${table.entityKind} = 'account' AND ${table.accountId} IS NOT NULL AND ${table.networkPoolId} IS NULL) OR (${table.entityKind} = 'pool' AND ${table.networkPoolId} IS NOT NULL AND ${table.accountId} IS NULL)`,
    ),
  ],
);


// Model aliasing & combos: replaces the dormant, disconnected
// `routing_policies` scaffolding. Aliases resolve a client-facing name to a
// real model; combos back a client-facing name with >=1 real models,
// auto-selected via `fallback` or `round_robin`.
export const modelComboStrategy = pgEnum("model_combo_strategy", ["fallback", "round_robin"]);

/** Canonical `ComboStrategy` union, derived from the enum above. Console
 * domain and routing layers import this instead of hand-typing their own mirror.
 * `ProviderRoutingStrategy` covers the same two values but persists on
 * `provider_routing_settings` beside `rotateCount`; sticky routing is gone. */
export type ComboStrategy = (typeof modelComboStrategy.enumValues)[number];

export const modelAliases = pgTable(
  "model_aliases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantRefRequired(),
    alias: text("alias").notNull(),
    targetModel: text("target_model").notNull(),
    ...timestampColumns(),
  },
  (t) => [uniqueIndex("model_aliases_tenant_alias_uidx").on(t.tenantId, t.alias)],
);
export type ModelAlias = typeof modelAliases.$inferSelect;

export const modelCombos = pgTable(
  "model_combos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantRefRequired(),
    name: text("name").notNull(),
    members: jsonb("members").notNull().$type<string[]>(),
    strategy: modelComboStrategy("strategy").notNull().default("fallback"),
    ...timestampColumns(),
  },
  (t) => [uniqueIndex("model_combos_tenant_name_uidx").on(t.tenantId, t.name)],
);
export type ModelCombo = typeof modelCombos.$inferSelect;

export const providerRoutingStrategy = pgEnum("provider_routing_strategy", [
  "fallback",
  "round_robin",
]);

export const providerRoutingSettings = pgTable(
  "provider_routing_settings",
  {
    providerId: text("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    tenantId: tenantRefNullable(),
    strategy: providerRoutingStrategy("strategy").notNull().default("fallback"),
    /** Requests served by one account before round robin advances. */
    rotateCount: integer("rotate_count").notNull().default(1),
    /** Per-account inflight ceiling applied to every account of this provider
     * (the field sits next to the failover/round-robin strategy in the UI).
     * `null` = UNLIMITED concurrency per account. */
    maxInflight: integer("max_inflight"),
    enabled: boolean("enabled").notNull().default(false),
    // When true, this provider's requests always dial direct. When false,
    // dispatch automatically selects among every active network pool the
    // tenant owns (least-loaded/non-cooldown) — never an admin-pinned pool.
    bypassProxy: boolean("bypass_proxy").notNull().default(false),
    /**
     * Text prepended to every request routed to this provider, as a canonical
     * `system` part.
     *
     * Per provider, not per tenant: the reason to add one is a property of the
     * upstream (it needs a nudge, a format reminder, or a routing hint), and a
     * single global prompt would corrupt every model that did not expect it.
     * NULL means "inject nothing", which is the default for every row.
     *
     * It lives here rather than on `providers` because that row is the bundled
     * catalog: `providers` rows for built-ins are seeded and owned by the
     * build, and the console refuses to write them. An operator must be able to
     * set a hint on a built-in provider too — `grok` and `codex` are exactly
     * the providers that need one — so the setting belongs with the other
     * per-provider operator settings.
     */
    systemPrompt: text("system_prompt"),
  },
  (table) => ({
    tenantProviderUnique: uniqueIndex("provider_routing_settings_tenant_provider_idx").on(
      table.tenantId,
      table.providerId,
    ),
    globalProviderUnique: uniqueIndex("provider_routing_settings_global_provider_idx")
      .on(table.providerId)
      .where(sql`tenant_id IS NULL`),
  }),
);

export const poolRoutingStrategy = pgEnum("pool_routing_strategy", [
  "least_loaded",
  "round_robin",
]);
export type PoolRoutingStrategy = (typeof poolRoutingStrategy.enumValues)[number];

/**
 * Per-tenant selection strategy across the tenant's active network pools —
 * the pool-group counterpart to `provider_routing_settings`. `least_loaded`
 * (default) keeps the weighted least-loaded scan with its rotating tie-break;
 * `round_robin` serves `rotate_count` requests per pool before advancing,
 * mirroring the account strategy, and skips capacity/cooldown pools the way
 * account failover does. An absent row reads as the default, so tenants that
 * never touch the toggle own no rows.
 */
export const poolRoutingSettings = pgTable("pool_routing_settings", {
  tenantId: tenantRefPrimaryKey(),
  strategy: poolRoutingStrategy("strategy").notNull().default("least_loaded"),
  /** Requests served by one pool before round robin advances. */
  rotateCount: integer("rotate_count").notNull().default(1),
});
export type PoolRoutingSettings = typeof poolRoutingSettings.$inferSelect;


export const API_KEY_MODES = ["personal", "share"] as const;
export type ApiKeyMode = (typeof API_KEY_MODES)[number];

/**
 * Inbound `/v1/*` keys never store plaintext secrets. Personal keys carry an
 * authentication hash; share templates carry policy and child keys point back
 * to the template that issued them.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantRefRequired(),
    keyHash: text("key_hash"),
    keyMode: text("key_mode").$type<ApiKeyMode>().notNull().default("personal"),
    parentKeyId: uuid("parent_key_id").references(
      (): AnyPgColumn => apiKeys.id,
      { onDelete: "cascade" },
    ),
    issuedClientIp: text("issued_client_ip"),
    issuedClientIpKey: text("issued_client_ip_key"),
    // Identifies the enrollment device that redeemed a shared link. The
    // enrollment page generates it once in localStorage and sends it on issue
    // and reveal, so the same browser can be shown its key again without a
    // second child being minted. NULL on keys not issued through enrollment.
    enrollmentDeviceKey: text("enrollment_device_key"),
    label: text("label").notNull(),
    scopes: jsonb("scopes").notNull().$type<readonly string[]>(),
    // Only the non-secret public key prefix is returned to the owner.
    keyPrefix: text("key_prefix"),
    // Personal keys retain an encrypted copy for the Studio handoff. Shared
    // children retain one so the enrollment page can show the same device its
    // key again; the ciphertext is only ever handed back to the request whose
    // device key matches the issued row.
    keyEncrypted: bytea("key_encrypted"),
    notesTitle: text("notes_title"),
    notesSubtitle: text("notes_subtitle"),
    notesBody: text("notes_body"),
    requestsPerMinute: integer("requests_per_minute"),
    dailyTokenLimit: bigint("daily_token_limit", { mode: "number" }),
    monthlyTokenLimit: bigint("monthly_token_limit", { mode: "number" }),
    lifetimeTokenBudget: bigint("lifetime_token_budget", { mode: "number" }),
    lifetimeTokensConsumed: bigint("lifetime_tokens_consumed", { mode: "number" })
      .notNull()
      .default(0),
    maxConcurrentRequests: integer("max_concurrent_requests"),
    providerAllowlist: jsonb("provider_allowlist").$type<readonly string[]>(),
    /** NULL unrestricted; [] explicitly denies every upstream account. */
    providerAccountAllowlist: jsonb("provider_account_allowlist").$type<readonly string[]>(),
    /** Copied policy identity, deliberately not SET NULL on session deletion. */
    primaryVendorSessionId: uuid("primary_vendor_session_id"),
    modelAllowlist: jsonb("model_allowlist").$type<readonly string[]>(),
    modelDenylist: jsonb("model_denylist").$type<readonly string[]>(),
    modelPrefix: text("model_prefix"),
    // Egress narrowing for everything this key sends. NULL keeps today's
    // per-account/provider routing untouched. `set null` on pool deletion:
    // dropping the pool must widen the key back to provider routing, not take
    // the key and its children with it.
    networkPoolId: uuid("network_pool_id").references(() => networkPools.id, {
      onDelete: "set null",
    }),
    createdAt: createdAtColumn(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("api_keys_key_hash_idx").on(table.keyHash),
    // One active child per canonical IP *within each template*. A global index
    // locks an address out of every other share after one enrollment.
    uniqueIndex("api_keys_active_shared_ip_uidx")
      .on(table.parentKeyId, table.issuedClientIpKey)
      .where(sql`${table.parentKeyId} IS NOT NULL AND ${table.revokedAt} IS NULL`),
    index("api_keys_tenant_id_idx").on(table.tenantId),
    index("api_keys_parent_key_id_idx").on(table.parentKeyId),
    check(
      "api_keys_mode_shape_check",
      sql`(
        (${table.keyMode} = 'personal' AND ${table.keyHash} IS NOT NULL
          AND ${table.parentKeyId} IS NULL AND ${table.issuedClientIp} IS NULL
          AND ${table.issuedClientIpKey} IS NULL)
        OR
        (${table.keyMode} = 'share' AND (
          (${table.parentKeyId} IS NULL AND ${table.keyHash} IS NULL
            AND ${table.keyEncrypted} IS NULL
            AND ${table.issuedClientIp} IS NULL AND ${table.issuedClientIpKey} IS NULL
            AND ${table.enrollmentDeviceKey} IS NULL)
          OR
          (${table.parentKeyId} IS NOT NULL AND ${table.keyHash} IS NOT NULL
            AND ${table.issuedClientIp} IS NOT NULL AND ${table.issuedClientIpKey} IS NOT NULL)
        ))
      )`,
    ),
  ],
);

export type ApiKey = typeof apiKeys.$inferSelect;


// Public bearer links for enrolling one shared key per resolved client IP.
// Only the hash is persisted; tokens are never stored.
/**
 * Share-link kinds, as a runtime tuple. Route schemas and DTOs project this
 * list rather than restating it.
 */
export const SHARE_LINK_KINDS = ["enroll"] as const;

/** One share-link kind. */
export type ShareLinkKind = (typeof SHARE_LINK_KINDS)[number];


export const shareLinks = pgTable(
  "share_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    apiKeyId: uuid("api_key_id")
      .notNull()
      .references(() => apiKeys.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    kind: text("kind").notNull().default("enroll"),
    active: boolean("active").notNull().default(true),
    createdAt: createdAtColumn(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // Retained for historical rows from the retired one-time setup-link flow.
    usedAt: timestamp("used_at", { withTimezone: true }),
    lastViewedAt: timestamp("last_viewed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("share_links_token_hash_idx").on(table.tokenHash),
    index("idx_share_links_api_key").on(table.apiKeyId),
    index("idx_share_links_active").on(table.active, table.kind, table.expiresAt),
    check("share_links_kind_check", sql`${table.kind} = 'enroll'`),
  ],
);


/**
 * Addresses refused shared access. A block carries the normalized client-IP
 * key the gateway already writes into `api_keys.issued_client_ip_key`, so a
 * block matches every key enrolled from that address without re-parsing text.
 * Prefix keys (`v4cidr:`/`v6cidr:`) block a whole range.
 *
 * `revoked_child_key_id` records which child key the operator blocked from the
 * dashboard; NULL means the block was created from the address alone (or the
 * key was deleted afterwards). `ON DELETE SET NULL` keeps the block alive when
 * a key is hard-deleted, which is what "block this IP" is supposed to mean.
 * `release_at` is the operator's optional expiry; `released_at` records a
 * manual lift.
 */
export const shareIpBlocks = pgTable(
  "share_ip_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantRefRequired(),
    blockedClientIp: text("blocked_client_ip").notNull(),
    blockedClientIpKey: text("blocked_client_ip_key").notNull(),
    revokedChildKeyId: uuid("revoked_child_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    reason: text("reason"),
    createdAt: createdAtColumn(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    releaseAt: timestamp("release_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("share_ip_blocks_active_uidx")
      .on(table.tenantId, table.blockedClientIpKey)
      .where(sql`${table.releasedAt} IS NULL`),
    index("share_ip_blocks_tenant_created_idx").on(table.tenantId, table.createdAt),
    check(
      "share_ip_blocks_ip_key_check",
      sql`${table.blockedClientIpKey} ~ '^(v4:[0-9]{1,10}|v6:[0-9a-f]{32}|v4cidr:[0-9]{1,10}/[0-9]{1,2}|v6cidr:[0-9a-f]{32}/[0-9]{1,3})$'`,
    ),
  ],
);

export type ShareIpBlock = typeof shareIpBlocks.$inferSelect;

/**
 * Console dashboard users — distinct from API-key tenants.
 */
export const consoleUsers = pgTable(
  "console_users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantRefRequired(),
    username: text("username").notNull(),
    email: text("email"),
    passwordHash: text("password_hash").notNull(),
    displayName: text("display_name"),
    isActive: boolean("is_active").notNull().default(true),
    isPlatformAdmin: boolean("is_platform_admin").notNull().default(false),
    isFirstBoot: boolean("is_first_boot").notNull().default(true),
    ...timestampColumns(),
  },
  (table) => [
    index("idx_console_users_tenant_id").on(table.tenantId),
    uniqueIndex("idx_console_users_username").on(table.username),
  ],
);

export type ConsoleUser = typeof consoleUsers.$inferSelect;

/**
 * Console sessions — HTTP-only, signed cookies.
 * Session metadata only; no secrets in JSON.
 */
export const consoleSessions = pgTable(
  "console_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => consoleUsers.id, { onDelete: "cascade" }),
    sessionToken: text("session_token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index("idx_console_sessions_user_id").on(table.userId),
  ],
);

export type ConsoleSession = typeof consoleSessions.$inferSelect;

/**
 * Console login lockout tracking — fail-closed rate limiting keyed by
 * client IP (login attempts happen before any user identity is known, so
 * this cannot be keyed by `console_users.id`). Persisted so a ban survives
 * a process restart and is shared across every app instance, instead of a
 * static in-process map that a second instance or a redeploy would forget.
 */
export const consoleLockouts = pgTable(
  "console_lockouts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ip: text("ip").notNull(),
    failureCount: integer("failure_count").notNull().default(0),
    windowUntil: timestamp("window_until", { withTimezone: true }),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    reason: text("reason"),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("idx_console_lockouts_ip").on(table.ip),
  ],
);


// Configuration-change audit has its own retention lifecycle; it is separate
// from metadata telemetry and short-lived optional payload capture.
export const adminAuditLog = pgTable(
  "admin_audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    createdAt: createdAtColumn(),
    actor: text("actor").notNull(),
    tenantId: tenantCascadeSetNull(),
    action: text("action").notNull(),
    target: text("target").notNull(),
    detail: jsonb("detail"),
  },
  (table) => [
    index("admin_audit_log_tenant_id_created_at_id_idx").on(
      table.tenantId,
      table.createdAt,
      table.id,
    ),
  ],
);


// Runtime preferences are stored in one validated JSONB bag. The filter
// master toggle remains a typed column because it is read on the proxy path.
export interface ConsoleSettingsPreferences {
  tenantConcurrencyLimit?: number | null;
  /** Normalizes provider-native thinking config for non-user final turns. */
  thinkingNormalizationEnabled?: boolean;
  /** Opt-in tool-result pruning; missing strength defaults to full. */
  rtkPruneEnabled?: boolean;
  rtkPruneLevel?: "lite" | "full" | "ultra";
  /** Opt-in minimal-code system directive; missing strength defaults to full. */
  ponyTailEnabled?: boolean;
  ponyTailLevel?: "lite" | "full" | "ultra";
  responsesReasoningSummary?: "auto" | "concise" | "detailed";
  telemetryPayloads?: "bounded" | "none";
  privacyMode?: "masked" | "full";
  /**
   * Who owns the single-password gate's secret. Absent means `env`: the
   * operator has not changed it from the console, so `LIANROUTER_CONSOLE_PASSWORD`
   * is authoritative and a rotated environment value is applied on boot.
   * `console` means the password was changed from the console and the stored
   * hash is authoritative — otherwise the next restart would silently revert
   * a password the operator just set on a public deployment.
   */
  consolePasswordManaged?: "env" | "console";
  /**
   * Fingerprint of the environment password at the moment the console claimed
   * ownership. Rotating `LIANROUTER_CONSOLE_PASSWORD` changes this value, which
   * is how the boot path tells "the operator wants the environment to win
   * again" apart from "nothing changed, keep the console's password". Without
   * it, a forgotten console password would need direct database surgery.
   */
  consolePasswordEnvFingerprint?: string;
  /**
   * Whether the daily xingchi check-in runs on its own while the gateway is
   * up. Absent means off: the operator has not opted in, and an unrequested
   * morning claim would be a surprise, not a convenience.
   */
  xingchiAutoClaim?: boolean;
  zxAutoClaim?: boolean;
}

export const consoleSettings = pgTable("console_settings", {
  tenantId: tenantRefPrimaryKey(),
  preferences: jsonb("preferences").notNull().default({}).$type<ConsoleSettingsPreferences>(),
  updatedAt: updatedAtColumn(),
});


// CLI Tools (CLI tool configuration): per-tenant mapping table that lets a coding-agent
// slot (e.g. Claude Code's "opus" slot) target a specific LianRouter model. Rows
// are opaque strings — validation happens at the API boundary against the
// tool registry, not in Postgres.
export const cliToolMappings = pgTable(
  "cli_tool_mappings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantRefRequired(),
    toolId: text("tool_id").notNull(),
    slotKey: text("slot_key").notNull(),
    sourceModel: text("source_model").notNull(),
    targetModel: text("target_model").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    updatedAt: updatedAtColumn(),
  },
  (table) => [uniqueIndex("cli_tool_mappings_key").on(table.tenantId, table.toolId, table.slotKey)],
);


// Per-(tenant, tool) settings: whether mappings are active and which mode
// (remote gateway vs local passthrough) the tool is configured for.
export const cliToolSettings = pgTable(
  "cli_tool_settings",
  {
    tenantId: tenantRefRequired(),
    toolId: text("tool_id").notNull(),
    mappingsEnabled: boolean("mappings_enabled").notNull().default(false),
    mode: text("mode").notNull().default("remote"),
    updatedAt: updatedAtColumn(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.toolId] })],
);


// Metadata-only request telemetry. Retention is configured independently of
// payload capture (`LIANROUTER_TELEMETRY_RETENTION_DAYS`, default 30 days).
// No prompt text, raw body, API key, encrypted-reasoning payload, or generic
// `payload` column — the schema structurally prevents those fields.
// Correlation columns intentionally have no catalog foreign keys, so a
// telemetry write never depends on provider-row lifetime.
export const telemetryEvents = pgTable(
  "telemetry_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    createdAt: createdAtColumn(),
    tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").notNull(),
    sourceSurface: telemetrySourceSurface("source_surface"),
    requestedModel: text("requested_model"),
    providerId: text("provider_id"),
    accountId: uuid("account_id"),
    networkPoolId: uuid("network_pool_id"),
    endpoint: text("endpoint"),
    apiKeyId: uuid("api_key_id"),
    userAgent: text("user_agent"),
    clientIp: text("client_ip"),
    latencyMs: integer("latency_ms"),
    ttfbMs: integer("ttfb_ms"),
    stream: boolean("stream"),
    status: telemetryStatus("status"),
    /**
     * HTTP status the client actually received. The `status` enum is the
     * internal terminal state (`completed`/`failed`/…), which collapses every
     * failure to one bucket; this column keeps the wire code, so a 503
     * admission rejection stays distinguishable from a 500 upstream failure
     * in the Usage status breakdown. NULL on rows written before the column.
     */
    httpStatus: integer("http_status"),
    /**
     * Which layer produced the failure: the gateway itself, the upstream
     * provider, or the network in between. Recorded beside `error_category`
     * because the category alone cannot separate them — `invalid_request` is
     * both "the caller sent a bad body" (ours) and "the upstream rejected the
     * body" (theirs), and an operator triaging a failure needs to know which.
     */
    errorOrigin: text("error_origin"),
    errorCategory: text("error_category"),
    inputTokens: integer("input_tokens"),
    cachedInputTokens: integer("cached_input_tokens"),
    outputTokens: integer("output_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 12, scale: 6 }),
    tokensPerSec: numeric("tokens_per_sec", { precision: 10, scale: 2 }),
    // Absolute epoch-millisecond event timestamps (~1.8e12) overflow integer
    // (int4): completed requests carrying observed stream timings failed
    // their telemetry insert and vanished from the console. bigint "number"
    // mode is safe here — epoch millis stay far below MAX_SAFE_INTEGER —
    // and keeps the columns JSON-safe like the token-budget bigints above.
    firstContentDeltaAtMs: bigint("first_content_delta_at_ms", { mode: "number" }),
    lastEventAtMs: bigint("last_event_at_ms", { mode: "number" }),
  },
  (table) => [
    index("idx_telemetry_created_at").on(table.createdAt),
    index("telemetry_events_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("telemetry_events_request_id_idx").on(table.requestId),
    index("telemetry_events_tenant_account_created_idx").on(
      table.tenantId,
      table.accountId,
      table.createdAt,
    ),
    /**
     * Serves the public share page's child-key aggregate (`share-usage.ts`):
     * membership on `api_key_id`, range and aggregate on `created_at`. Without
     * it every share render scanned the largest table in the schema.
     */
    index("telemetry_events_api_key_created_idx").on(table.apiKeyId, table.createdAt),
  ],
);

/** Durable aggregates retained after metadata telemetry expires. */
export const TELEMETRY_USAGE_IDENTITY_TYPES = ["account", "api_key"] as const;
export type TelemetryUsageIdentityType = (typeof TELEMETRY_USAGE_IDENTITY_TYPES)[number];

export const telemetryUsageTotals = pgTable(
  "telemetry_usage_totals",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    identityType: text("identity_type").$type<TelemetryUsageIdentityType>().notNull(),
    entityId: uuid("entity_id").notNull(),
    requests: bigint("requests", { mode: "number" }).notNull().default(0),
    errors: bigint("errors", { mode: "number" }).notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull(),
    updatedAt: updatedAtColumn(),
  },
  (table) => [
    primaryKey({
      name: "telemetry_usage_totals_identity_pk",
      columns: [table.tenantId, table.identityType, table.entityId],
    }),
    check(
      "telemetry_usage_totals_identity_type_check",
      sql`${table.identityType} IN ('account', 'api_key')`,
    ),
  ],
);


export const telemetryPayloads = pgTable(
  "telemetry_payloads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
    requestId: uuid("request_id"),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /**
     * Holds `{ _payload_ref }` pointing at the frame file that carries the
     * captured bodies. The bodies themselves are never stored in a column —
     * this row is only the index into the frame store.
     */
    requestBody: jsonb("request_body"),
  },
  (table) => [
    index("telemetry_payloads_request_id_idx").on(table.requestId),
    index("telemetry_payloads_tenant_request_idx").on(table.tenantId, table.requestId),
    index("telemetry_payloads_expires_idx").on(table.expiresAt),
  ],
);


// Studio playground sessions: per-tenant saved chats (+ generated-media refs)
// for the console Studio page. Message/media shapes are validated at the API
// boundary (console/domains/studio.ts), not in Postgres — rows stay opaque
// JSONB so the playground can evolve without migrations.
export const studioSessions = pgTable(
  "studio_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantRefRequired(),
    title: text("title").notNull().default("New session"),
    model: text("model").notNull().default(""),
    systemPrompt: text("system_prompt").notNull().default(""),
    messagesJson: jsonb("messages_json").notNull().default([]),
    mediaJson: jsonb("media_json").notNull().default([]),
    ...timestampColumns(),
  },
  (table) => [index("studio_sessions_tenant_updated_idx").on(table.tenantId, table.updatedAt)],
);

/**
 * Prompt Injection (console "Prompt Injection" page).
 *
 * One row per target — there is deliberately no profile library and no
 * binding step: `(tenant_id, scope, target)` is unique and every target owns
 * exactly one entry.
 *
 *   scope "global" → target ''            one for the whole tenant
 *   scope "key"    → target <api key id>  one persona per key holder
 *   scope "model"  → target <model name>  one per model name clients call
 *
 * `mode` picks the shape of the entry: `prompt` injects `content` as system
 * text; `script` injects `turns` as fake history. `preset` is the editor's
 * starting persona (`custom` means the operator wrote it); it never changes
 * how the entry is applied. `position` is only meaningful for `prompt`.
 *
 * Rows are tenant-scoped on purpose: a gateway serves several tenants from one
 * process, and a router-wide persona would leak one tenant's instructions into
 * another tenant's conversations.
 */
export type PromptInjectionScope = "global" | "key" | "model";
export type PromptInjectionMode = "prompt" | "script";
export type PromptInjectionPreset = "custom" | "assistant" | "uncensored" | "lian";
export type PromptInjectionPosition = "prepend" | "append";

export interface PromptInjectionTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export const promptInjections = pgTable(
  "prompt_injections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantRefRequired(),
    scope: text("scope").$type<PromptInjectionScope>().notNull(),
    target: text("target").notNull().default(""),
    /** Operator-facing name for the saved entry; empty means untitled. */
    name: text("name").notNull().default(""),
    /** Exactly one entry per (tenant, scope, target) is the applied one. */
    active: boolean("active").notNull().default(true),
    mode: text("mode").$type<PromptInjectionMode>().notNull().default("prompt"),
    preset: text("preset").$type<PromptInjectionPreset>().notNull().default("custom"),
    content: text("content").notNull().default(""),
    turns: jsonb("turns").$type<readonly PromptInjectionTurn[]>().notNull().default([]),
    position: text("position").$type<PromptInjectionPosition>().notNull().default("append"),
    enabled: boolean("enabled").notNull().default(true),
    /**
     * Requests this entry must not touch. All four lists are exclusions, not
     * allowlists: an empty list excludes nobody, so a newly saved entry
     * behaves exactly as it did before these columns existed.
     *
     * `excludedClientIps` holds normalized client addresses (IPv4, or IPv6
     * with the `::ffff:` mapped prefix stripped); `excludedApiKeyIds` holds
     * API-key row ids, including share children.
     *
     * `excludedProviders` holds provider ids and `excludedModels` holds model
     * names, matched against every name the gateway could bill the request
     * under: the requested name, `provider/model`, the bare model id, and each
     * route candidate's own provider and model. A name on either list skips
     * the entry for that request, which is what "do not inject into this
     * provider, or into this model" means when the same persona is global.
     */
    excludedClientIps: jsonb("excluded_client_ips").$type<readonly string[]>().notNull().default([]),
    excludedApiKeyIds: jsonb("excluded_api_key_ids").$type<readonly string[]>().notNull().default([]),
    excludedProviders: jsonb("excluded_providers").$type<readonly string[]>().notNull().default([]),
    excludedModels: jsonb("excluded_models").$type<readonly string[]>().notNull().default([]),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("prompt_injections_tenant_scope_target_name_idx").on(
      table.tenantId,
      table.scope,
      table.target,
      table.name,
    ),
    // One active persona per target: saving or activating an entry deactivates
    // its siblings, and the resolver reads only the active one.
    uniqueIndex("prompt_injections_active_target_uidx")
      .on(table.tenantId, table.scope, table.target)
      .where(sql`${table.active}`),
    index("prompt_injections_tenant_idx").on(table.tenantId),
    check("prompt_injections_scope_check", sql`${table.scope} in ('global', 'key', 'model')`),
    check("prompt_injections_mode_check", sql`${table.mode} in ('prompt', 'script')`),
    check("prompt_injections_preset_check", sql`${table.preset} in ('custom', 'assistant', 'uncensored')`),
    check("prompt_injections_position_check", sql`${table.position} in ('prepend', 'append')`),
  ],
);

export type PromptInjection = typeof promptInjections.$inferSelect;

/**
 * Per-account growth-activity report bookkeeping (`POST {base}/v2/report`).
 *
 * One row per account, not one per attempt: the upstream scores a login streak,
 * so the durable fact is "when was this account last reported". `hit_at` is the
 * last *successful* report and is never cleared by a later failure, because a
 * transient error must not make an already-credited account look uncredited —
 * `last_state`/`last_error` carry the latest attempt instead.
 *
 * The primary key is the account id rather than a surrogate: there is exactly
 * one report state per account, and the cascade means deleting an account takes
 * its bookkeeping with it instead of leaving an orphan row the console would
 * have to filter.
 */
export const providerReportHits = pgTable("provider_report_hits", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => providerAccounts.id, { onDelete: "cascade" }),
  providerId: text("provider_id").notNull(),
  hitAt: timestamp("hit_at", { withTimezone: true }),
  hitCount: integer("hit_count").notNull().default(0),
  lastState: text("last_state").$type<"reported" | "error">(),
  lastError: text("last_error"),
  updatedAt: updatedAtColumn(),
});

export type ProviderReportHit = typeof providerReportHits.$inferSelect;

/**
 * Recurring report schedule, one row per provider.
 *
 * `last_run_at` is the scheduler's cursor, kept separate from `updated_at`
 * because the two answer different questions: `updated_at` is "when did the
 * operator last edit this", `last_run_at` is "when did the sweep last fire it".
 * Deriving the interval from `updated_at` would let a settings edit silently
 * postpone a run that was already due.
 */
export const providerReportSchedule = pgTable("provider_report_schedule", {
  providerId: text("provider_id").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  accountsPerRun: integer("accounts_per_run").notNull().default(5),
  intervalMinutes: integer("interval_minutes").notNull().default(60),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  updatedAt: updatedAtColumn(),
});

export type ProviderReportSchedule = typeof providerReportSchedule.$inferSelect;

/**
 * Appeal bookkeeping for upstream-banned accounts, one row per account.
 *
 * The health classifier marks the ban (`policy_blocked_banned`) by disabling
 * the account; the appeal is a single upstream POST under the account's own
 * token. This table is the console's memory: whether a ban was appealed, when,
 * with what message, and the upstream's `feedback_id` acknowledgement. A failed
 * re-appeal overwrites `lastState`/`lastError` but never an existing
 * `appealedAt` — an acknowledged appeal stays acknowledged.
 */
export const providerAccountAppeals = pgTable(
  "cb_appeals",
  {
    accountId: uuid("account_id")
      .primaryKey()
      .references(() => providerAccounts.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    appealedAt: timestamp("appealed_at", { withTimezone: true }),
    appealCount: integer("appeal_count").notNull().default(0),
    feedbackId: bigint("feedback_id", { mode: "number" }),
    /**
     * ZCode's acknowledgement, which is a string (`ZCT-…`) rather than the
     * buddy family's numeric `feedback_id`. Both columns exist because the two
     * upstreams answer differently and one row shape serves both; exactly one
     * of them is set per acknowledged appeal.
     */
    ticketId: text("ticket_id"),
    lastState: text("last_state").$type<"appealed" | "error">(),
    lastError: text("last_error"),
    message: text("message"),
    /**
     * Derived outcome of an acknowledged appeal. The upstream never reports it
     * (`POST /v2/feedback` answers only `feedback_id`), so it is inferred from
     * whether the account works again: a successful probe proves an accepted
     * appeal, and a still-restricted probe on an appeal older than
     * `APPEAL_DECLINE_AFTER_MS` marks it declined. NULL means undecided.
     */
    verdict: text("verdict").$type<"accepted" | "declined">(),
    /** When `verdict` was last derived; NULL while the appeal is still pending. */
    verdictCheckedAt: timestamp("verdict_checked_at", { withTimezone: true }),
    updatedAt: updatedAtColumn(),
  },
  (table) => [
    index("cb_appeals_provider_idx").on(table.providerId, table.appealedAt),
    check(
      "cb_appeals_verdict_check",
      sql`${table.verdict} IS NULL OR ${table.verdict} IN ('accepted', 'declined')`,
    ),
  ],
);

export type ProviderAccountAppeal = typeof providerAccountAppeals.$inferSelect;
