# Console

`src/console/` is the management-console control plane: an Elysia API at `/console/api`, the
unauthenticated public share surface (`/share/*`), the unauthenticated model-status readout
(`/status/models`), and the static SPA host (`/`, `/console`, `/share`, `/status`). It owns dashboard authentication and every operator mutation, behind per-tenant
access checks, `admin_audit_log` writes, and route-snapshot invalidation so the next `/v1/*`
request sees the change. It never proxies inference traffic.

The console needs Redis (OAuth flow state and the quota cache are Redis-backed), so
it mounts only when a Redis client exists. Sessions are not: they live in
`console_sessions` (Postgres), and CSRF is stateless. Under
`REDIS_MODE=single_instance_local` the process serves `/v1/*`, `/health` and
`/metrics` with no `/console/api/*` and no share surface; `ProductionAppDeps.consoleApi`
is optional for exactly that reason.

## Layout

```text
src/console/
  console-router.ts       /console/api composition root (CSRF + limiter + session guard, and the
                          bearer-API-key fallback for catalog routes)
  dashboard-assets.ts     static SPA host: entry documents for /, /console, /share, /status + CSP/traversal guards
  domain-registration.ts  wires every domain with explicit Drizzle stores + ConsoleDomainContext
  auth/                   cookie sessions, first-boot, lockout, password rotation
  shared/                 cross-domain contract: errors.ts (ConsoleDomainError, requireTenantScope,
                          requireTenantAnyScope for routes two principal kinds reach with different
                          scope vocabularies),
                          query.ts (the one list-limit parser), elysia-schema.ts (literalUnion:
                          projects a canonical runtime tuple into an Elysia t.Literal union)
  providers/              provider + model + account control plane (catalog/ CRUD + /v1/models,
                          detail/ dispatch tuning, oauth/ login flows)
  routing/                operator routing targets (model/ alias+combo, pools/ egress proxies)
  settings/               per-tenant runtime preferences
  prompt-injection/       global / per-key / per-model injected personas (prompt or chat script)
  quota/                  provider-account quota views + refresh orchestration
  notifications/          real provider reward feed: read-only probes, per-account snapshots,
                          confirmed check-in evidence, and tenant-filtered notification DTOs
  domains/                api-keys, studio, live/logs, stats, audit, performance, sse
  generation/             image/video generation: model catalog from output modalities,
                          async task submission/polling, and a bounded media proxy
  cli-tools/              CLI-agent onboarding + host injectors (injectors/ holds the per-tool
                          InjectorSpecs; CONTRACT.md is the spec contract)
  share/                  public enrollment and owner-side shared-key activity
  status/                 unauthenticated model-health readout (GET /status/models): telemetry
                          buckets + per-model cooldown state, scoped to the models a live share
                          key publishes — the surface behind the public /status page
  backup/                 export/restore of config + telemetry metadata, and the router-export
                          importer (nine-router.ts)
  automation/             CodeBuddy growth control plane under `/console/api`:
                          `report/` (activity-report bookkeeping, batch hit, and the
                          recurring schedule the quota sweep fires) and `appeal/`
                          (banned-account appeal submission and verdict recheck)
  remote-support/         Local-only cloudflared/Tailscale management (`/remote-support*`)
                          with live verified URL override and operator authorization
  update/                 launcher-mediated self-update (`/update*`): reads the launcher's
                          run/control.json and proxies its loopback control plane
```

## Provider reward notifications

`GET /console/api/notifications` requires `dashboard:read`. It lists enabled,
non-disabled AutoClaw, CodeBuddy CN (`cbcn`), and ZCode accounts visible to the
caller. Platform admins see all eligible accounts; tenants see owned and shared
accounts only. Responses never contain credentials or raw upstream errors.

The first read returns `pending: true` with explicit unknown status and schedules
background probes, with three accounts in flight at most. Account snapshots are
shared across tabs: check-in reads are cached for one minute, ZCode listings for
five minutes. No notification read claims a reward. CodeBuddy uses the status
endpoint only; ZCode lists current, distinct campaigns and excludes expired,
future, and locally redeemed plans.

Confirmed manual/sweep Buddy check-ins and current-day AutoClaw desktop relay
claims save separate three-day evidence. The daily sweep's reservation marker
is never interpreted as success. AutoClaw's retired task-proxy result is not
event check-in evidence: due status needs a current (at most ten-minute-old)
desktop observation for the vendor day; a confirmed completed observation lasts
for that day. Missing, stale, processing, and rejected status stays unverified.

The dashboard bell polls while active, displays unread counts, links to the
provider/account, and stores capped read IDs per signed-in user on that browser.
A due-to-completed transition has a distinct ID, while repeated polls of the
same account/day or campaign do not create duplicates. Check-in and plan-claim
mutations invalidate the feed. These are in-console notifications, without
browser push permission or external messages.

## Conventions

The dominant pattern is **contracts-holds-everything**: `contracts.ts` holds the DTOs, the
`Store` interface, the operations factory, and `create*Routes`, with the sibling `store.ts` as
the Drizzle implementation. `providers/catalog/` splits projections, model operations, and the
read-only `/v1/models` surface into their own files; `providers/detail/` keeps `contracts.ts`
types-only, `cli-tools/contracts.ts` also carries the runtime `TOOL_REGISTRY`/`TOOL_IDS`, and
`providers/oauth/` has no `contracts.ts` at all (`routes.ts` only); `auth/` is the one domain
with none — its
routes live in `session.ts`, its policy and persistence in `service.ts`. `shared/errors.ts` is
the one error/access contract every domain throws through (`ConsoleDomainError` →
`errorResponse`; `requireTenantScope` narrows to a tenant, `requireTenantAnyScope` does the
same for a route reachable by a browser session and a tenant API key whose scope vocabularies
differ); `shared/query.ts` is the one
list-limit parser every `limit` query parameter goes through (`parseQueryLimit`: absent or
empty → the endpoint's default, non-numeric → `invalid_limit`, otherwise clamped to `[1, cap]`).
`shared/elysia-schema.ts`'s `literalUnion` builds a string-literal union from the canonical
runtime tuple that declares those values, so an Elysia body schema is a projection of the one
declaration the TypeScript union and the operations validator read — not a hand-restated copy
that silently falls a member behind.

## The mutation epilogue

Every privileged write records through the domain's `auditSink`, then calls
`snapshotInvalidator.invalidate()` so `/v1/*` dispatch picks up the new revision without a
restart. Covered groups: `providers/catalog` and `providers/detail` (provider, model, account,
routing preference), `providers/oauth` (account creation), `routing/model` and `routing/pools`
(aliases, combos, pools), `cli-tools` slot mappings, `quota` deletes, and `backup` restore (a
committed restore replaces the same routing rows wholesale). Two exceptions:
`settings` and `domains/api-keys` are registered without a snapshot invalidator (their writes
do not change routing), and the tenant-scoped `quota` status flips invalidate the snapshot but
write no audit row — only the global variants and `DELETE /accounts/:id` are audited. Audit is
**fail-open by design** — `AuditRecorder.record` logs failures to
stderr and never blocks the mutation it describes; a routing-visible write that skips
invalidation leaves the data plane stale until restart.

API-key `providerAccountAllowlist` narrows routing to explicit local leaf IDs; NULL is
unrestricted and an empty array denies all. `primaryVendorSessionId` prefers selected
eligible leaves under one Xingchi login without changing global account priority.
`GET /api-keys/account-options` is passive and owner-only; it includes disabled/unknown
rows and missing selected IDs when `keyId` is supplied. Optional repeated `providerIds`
parameters constrain leaf retrieval by exact `providerId` in the database query (no comma
splitting). Active filters never synthesize missing saved selections, preserve the saved
allowlist unchanged, and include vendor accounts only if `xingchi` is selected. An omitted
filter preserves the full roster and unavailable-selection placeholders. Dashboard queries
sort/deduplicate provider IDs for both the cache key and repeated parameters; an empty
selection omits the filter. Explicit POST to
`/api-keys/account-options/refresh` reconciles official Xingchi vendor metadata by full-key
fingerprint plus exact tenant/session, never labels or model families. Unknown metadata
cannot be selected for restricted Xingchi sharing. Each selected session permits at most
one leaf per authoritative vendor group. Generic provider leaves do not require vendor
metadata. Children copy policy and primary at issuance: editing a template affects future
children only, while revocation still revokes existing children. Key policy is reloaded
at request authentication; source-account metadata refresh invalidates the route snapshot.


## Auth (`auth/`)

Sessions are opaque hashed DB tokens, not JWTs — the raw secret lives only in the
`session_token` HttpOnly cookie and is never returned in JSON. The domain covers login, status,
refresh, logout, first-boot setup, and password rotation.

Login resolves client identity through the trusted-proxy boundary (503 when the peer address is
unavailable), checks the `identifier:clientIp` lockout key (429 + `retry-after`), verifies the
argon2id hash, and sets session plus CSRF cookies. First-boot setup is gated on `requiresSetup`
(no users exist) and creates the default tenant, platform-admin user, and gateway key in
one advisory-locked transaction with in-process single-flight; change-password rotates the hash
and deletes all other sessions in the same transaction. CSRF is double-submit: login and refresh
set a fresh CSRF cookie beside the session cookie, and logout clears both.

**Login identity.** A console username identifies a user regardless of capitalization:
`ConsoleUserStore.findByUsername` matches with `lower(username) = lower($1)` (not `ilike` — the
submitted value is user input, and `%`/`_` in it must not act as wildcards). Because the unique
index on `console_users.username` is case-sensitive, two rows may differ only by case; that is a
broken invariant rather than a tie to break, so the lookup reads up to two matches and resolves
neither, letting the caller take its ordinary `unknown_user` path. Usernames are **stored as
typed** and matched case-insensitively: first-boot setup writes the operator's spelling verbatim
(it only runs on an empty table, so it cannot collide), and boot reconciliation compares
case-insensitively before deciding to insert the gate user, so it updates a row stored `Admin`
instead of adding a second `admin`. The lockout key is the *other* concern and stays case-folded
(`lowercased-username:clientIp`): one bucket per human, so re-casing the name cannot reset the
failure counter.

**Single-password ownership.** `LIANROUTER_CONSOLE_PASSWORD` seeds the gate but does not own it
forever. `resolveEffectiveConsolePassword` reports which side is authoritative: while the
environment owns it, login compares against that value and boot re-seeds a rotated one; after a
password change from the console, the stored hash wins and boot leaves it alone. Ownership lives
in `console_settings.preferences.consolePasswordManaged`, read through the gate user's own tenant
(never an arbitrary row). The claim also stores a hash of the environment value at claim time
(`consolePasswordEnvFingerprint`); a later mismatch means the operator rotated `.env`, which
releases ownership so the environment value applies again — the recovery path when the console
password is forgotten. A claim with no fingerprint cannot prove the value was unchanged and is
treated as rotated, because the alternative strands the operator outside their own console.

Releasing ownership is scoped to the reconciled tenant (`console_settings` is one row per tenant;
an unscoped update cleared the flag on every tenant at once). Boot reconciliation logs exactly one
`warn` line when it changes something — ownership claimed or released, or the hash rewritten — and
stays silent on the no-op path, which runs on every restart. The line carries the decision and the
tenant id, never a password, hash, fingerprint, or token; the sink is injected so tests record it
without patching the process logger.

**Gate tenant.** The gate account is placed in the canonical tenant, chosen by an explicit order —
`name = 'Default'` first, then `created_at`, then `id` — not by an unordered `limit(1)`. Insert order
made the credential's home depend on whatever else the database held, so a deployment carrying a
throwaway tenant could attach `admin` to it; deleting that tenant cascaded the account away and the
next boot placed it somewhere else again. The console then had no account to sign in with and
answered `Invalid credentials` for a password nobody had changed.

The login screen's default-password hint is a claim about a *usable credential*, so it is
`usesDefaultPassword && !consoleManaged`. `resolveConsolePasswordGate` is sync and process-scoped
and cannot read the DB, so `consolePasswordGateWithOwnership` applies the ownership flag the
request already resolved; `/auth/first-boot` therefore hides the hint the moment the console owns
the secret, even when the environment value never changed from the shipped default.

**Invariants.** Session rows store `hashSecret(token)`; the plaintext is handed to the route
once for cookie-setting and never persisted or logged. Cookie and DB expiry share one
`SessionCookiePolicy` (48h, HttpOnly, SameSite Lax, Secure in production or behind a trusted TLS
terminator), and `securePolicyForRequest` honors `x-forwarded-proto: https` only from a peer
inside the trusted-proxy boundary. A malformed or foreign-scheme hash verifies as `false` rather
than throwing — a corrupt row is a counted login failure, not a 500. An unknown user and a bad
password return an identical 401, so account existence is not oracle-able. IP bans
(`security.ip_banned`) are audited best-effort but enforced from the DB row, so a failed audit
write never lifts a ban.

**Two principals, one authorization decision.** The composition root resolves a session cookie
first; when none is present it falls back to a bearer API key, resolved through the same
`resolveApiKeyAuthorization` path `/v1` uses, so scopes and revocation behave identically on both
surfaces. The fallback is deliberately narrow: an absent or unparsable `Authorization` header
means "not a key", the request stays unauthenticated, and the route rejects it with its own 401 —
a browser that sends a stray header is not told its session is invalid. This is what lets a key
register a BYOK upstream or add a model without a browser session. Catalog writes need
`providers:write` / `models:write`, which `dashboard:write` deliberately does **not** imply: a key
minted to change a display setting must not thereby be able to change where traffic goes. The
session is granted the catalog scopes by name (`consoleSessionScopes`) because the dashboard is
the operator; a regular console user holds the read scopes only.

## Providers (`providers/`)

BYOK provider CRUD, per-provider model rows, credential accounts, OAuth login, and per-provider
routing preferences; reads are tenant-scoped (`providers:read`/`models:read`, which the console
session holds alongside `dashboard:read`).

Creates validate the slug (`isBundledProviderId` reserves built-ins), the compatibility profile,
and the wire family; BYOK models in the body are registered and `syncByokProvider` re-registers
the adapter so the provider is dispatchable immediately. Shared (tenant-null) providers are
editable only through the `platform:admin` `/platform/global/:providerId` path, where built-ins
accept enable/disable only. `POST /providers/:providerId/models/sync` is the one catalog
operation that additionally requires `platform:admin` on a tenant-scoped provider, so a plain
`dashboard:write` operator cannot resync their own provider's models. A provider response
also carries `supportedWireFamilies` — the wires that provider may actually serve, derived
by the backend from the registry (built-ins) or the BYOK profile (custom). The dashboard
constrains its Add-Model wire selector to that set instead of re-deriving the rule, so a
Messages-only custom provider can never be driven onto the chat wire. `setModelEnabled` is the hard routing invariant `route-catalog.ts`
filters on: built-in models can be disabled per tenant (`tenantDisabledModels`) but never
deleted (`builtin_model_immutable`). Accounts soft-revoke via `status: disabled` and export
decrypted secrets as a downloaded file, never rendered. OAuth advertises the fixed loopback URI
`http://127.0.0.1:59653/callback`; the server-side console callback remains the exchange
endpoint, so token material never reaches the dashboard.

**Stale global rows are deletable, not adopted.** `seedBundledProviders` only upserts, so a
provider that leaves the bundle keeps its `providers` row with `tenant_id IS NULL`. The tenant
route `DELETE /providers/:providerId` therefore deletes with the same `globalOrOwnedBy`
predicate `list`/`get` read, gated on `!isBundledProviderId` (bundled ids answer
`provider_is_builtin`). This is not a widening of tenant authority: `createProvider` always
writes the caller's tenant id, so a global row whose id is not bundled can only be that kind of
leftover — never another tenant's provider, which stays outside the predicate and answers
`provider_not_found`. Such a row is projected with `stale: true` and the card says it was removed
from the bundle rather than presenting it as a custom provider the operator created. Pruning at
boot is deliberately not done: deleting a provider row cascades its accounts, models, and routing
settings, which would destroy configuration for a removal the operator may not have intended, so
the operator deletes it explicitly through this route.

Per-provider routing preferences (`GET`/`PATCH /providers/:providerId/routing`) are the
operator's own settings, so they live on `provider_routing_settings` rather than on the
`providers` row: a built-in provider's row is seeded and owned by the build, and the console
refuses to write it (`provider_is_builtin`). That is what lets an operator set a system prompt on
a built-in provider — `systemPrompt` is text prepended to every request routed to it, and
`normalizeSystemPrompt` trims it, caps it, and maps an empty value to NULL so a blank field clears
the column instead of storing an empty system message. A tenant row overrides the global
(`tenant_id IS NULL`) row **per field**, not as a whole row, so a tenant that only changed its
strategy still inherits a globally set prompt; `DrizzleProviderDetailStore.getRouting` and
`resolveSystemPrompt` in `transport/routing/route-catalog.ts` read the same chain, so the panel
and the wire cannot disagree.

An account's egress is one of three modes, chosen on create/update and rendered by the dashboard's
per-account **Egress** picker:

- `networkPoolId` set pins the account to one pool. The pool must belong to the caller's tenant
  (`network_pool_not_found` otherwise, checked before the write so a foreign pool cannot route this
  tenant's credential through an address another tenant controls).
- `bypassProxy: true` pins it to **direct** — never a pool, even when the provider's own routing
  routes through the tenant group. This is the per-account override of
  `provider_routing_settings.bypass_proxy`.
- Neither set (the default) joins the tenant's provider-wide pool group.

`null` on `networkPoolId` detaches back to the group, and omitting a field leaves it alone. The two
egress columns are mutually exclusive: a request carrying both is rejected with `invalid_request`,
and a patch that names one mode clears the other in the same write, so the picker's round trip cannot
strand an account on the mode it just left. The response carries the pool **id**, not a label — the
dashboard joins it against the pool list it already loads, so renaming a pool cannot leave a stale
label on an account.

`PATCH /providers/xingchi/accounts/:accountId` accepts `isPrimary: boolean` for a
tenant-owned account. Omission preserves the selection; `false` removes it. Each
account is independent, so any number can be primary without disabling siblings.
Account responses emit the persisted `isPrimary` boolean (optional in the public DTO
for older response readers). Other providers reject primary mutations. The existing
ownership predicate, audit epilogue, and snapshot invalidation apply unchanged.

**Invariants.** Account responses never carry secrets; only the export path decrypts, via the
refresh-aware `resolveCredential`, and only for tenant-owned accounts. Compatibility-profile
writes reject unknown fields, adapter-owned headers, and control characters, endpoint paths must
be absolute and CRLF-free, and SSRF-sensitive fields (`credentialUrl`) are presentation-only.

## Routing (`routing/`)

Operator-defined routing targets (aliases and combos) and tenant network pools.

Alias creation rejects self-references, duplicate names, cycles (`aliasCycleExists`, depth 16
matching the engine's `resolveAlias` bound), and targets that resolve to nothing
(`targetResolves` walks alias chains, then combos, then `isKnownModel`). Combo members must each
resolve to a known alias, combo, or model, and nesting is limited to one level
(`combo_nesting_too_deep`) because `RoutingEngine.plan` expands only one level at dispatch;
strategies are `fallback`/`round_robin` only — a rule the `ComboSchemaParity` compile-time check
enforces.

An alias deliberately separates the name a client sends from the model that serves it, and
telemetry keeps both: Request Detail shows `requested_model` as the client-facing name while the
provider/account columns come from the resolved target. A row asking for `claude-opus-5` and
showing `opencodeft` (a CLI mapping or tenant alias at work) is the feature behaving as
configured — not a model copied onto the wrong provider. Resolution order lives in
`TRANSPORT.md` (planning); CLI-mapping variants follow the `cli-tools/` scope gate below.

Discovery applies the same separation. `isModelAllowed` matches a bare allowlist entry against
every qualified form on purpose — "this model, any provider" is the dispatch intent — so
`PublicModelCatalogStore` subtracts the qualified forms itself before publishing `/v1/models`:
when an allowlisted name is an alias or combo, its bare name is the single public entry and every
catalog row whose *bare* name matches is hidden, even when that row nests its own path
(`cline-free/deepseek-v4.1-flash` beside the alias `deepseek-v4.1-flash`). Comparing only the
full `modelId` let exactly those nested rows through, so a key allowlisted to three aliases also
advertised whichever providers happened to nest the same bare names. An explicitly qualified
allowlist entry is an unambiguous grant of that exact row and is never shadowed.

An alias entry mirrors its target's real limits, which means walking the same chain dispatch
walks: an alias usually targets a *combo* name (`muse-spark-1.3` → `muse-pool`), and a combo
member may itself be an alias or combo. Reading only the immediate target finds no catalog row —
a name carries no limits of its own — so the entry fell back to invented defaults (200k/64k) that
understated the route and made a 1M-token pool look like a 200k one. The walk is bounded to 16
hops, matching the engine's `resolveAlias`; a pool advertises the minimum across the ids it can
reach, and only the modalities every member shares, because dispatch may pick any of them.

Pools are CRUD plus health checks that dial a public canary through the pool's real dispatch agent.
HTTP 402 and 407 mean the proxy answered but refused the tunnel, so checks report `reachable` with
the response code and the console labels it "Proxy refuses tunnel" — the proxy is up, nothing routes
through it. Because the pool is unusable for dispatch, that response during dispatch disables it from
routing and records the reason in `health_events`; the same response during a manual probe does not,
so a freshly provisioned exit that answers 407 for a moment is not parked. The asymmetry runs the
other way too: a *successful* probe is dispatch-grade evidence, so it resets `consecutiveFailures`,
clears `cooldownUntil`/`lastError*`, sets `lastSuccessAt`, and promotes a `degraded`/`cooldown` pool
back to `active` with a health event and an SSE publish. A `disabled` pool is never resurrected by a
probe; operators re-enable it explicitly after fixing payment or credentials, and re-enabling clears
the same fields from any parked state.
Other transport failures remain `Unhealthy`/`Timeout` and dispatch health is maintained by
pool-bound requests. A successful pooled dispatch recovers degraded/cooldown pools immediately.
Operators can inspect `GET /:poolId/health-events`; mutations release the cached dial agent
(`poolAgentReleaser`), and responses redact legacy secret config keys and surface only
`hasCredential`. The pool row shows `lastSuccessAt` as `Last success …` or `Never` beside the
failure count, and the row's `cooldownUntil` is carried out of the store rather than dropped, so a
parked pool states its reason. `Never` is not the same fact as "healthy": an `active` row with zero
failures may simply have never carried a request, and `lastSuccessAt` is the only field that
separates the two.

Pool selection strategy is per-tenant (`GET`/`PATCH /strategy`): `least_loaded` (default, absent
row reads as default) or `round_robin`, striding the per-tenant pool cursor by `rotateCount`
(`POOL_ROUTING_STRATEGIES`, `PoolStrategySetting`, `DEFAULT_POOL_STRATEGY`; persisted in
`pool_routing_settings`, read into the route snapshot as `poolRouting`, and applied at dispatch
as `PoolRotation` — see `NETWORK.md` admission and `TRANSPORT.md` routing). Updates validate the
strategy (`invalid_pool`) and clamp `rotateCount` to 1..1000 (`invalid_pool_limits`), record the
`network_pool.strategy_updated` audit event, and invalidate the route snapshot.

**Invariants.** Tenant scoping is enforced at the operations layer (`requireTenantScope`) and
again in store queries (`globalOrOwnedBy` / `ownedByOnly`), and pool endpoints can never point
at loopback or internal hosts. Operators may set `active`/`disabled`; health policy may also
disable a pool after HTTP 402/407. `degraded` and `cooldown` remain health-machine-owned.
Manual checks are asymmetric by design: a failing probe records diagnostics only, while a
successful one is dispatch-grade evidence and promotes a parked pool, so "a manual check never
touches dispatch health" is not the invariant — "a manual check never *demotes* on failure" is.
Credentials are encrypted on write (`encryptCredential`) and never rehydrated on read; only
prefix-length hints leave the store. A credential pasted inside the endpoint
(`http://user:pass@host:port`) is split out before validation so it lands in the encrypted column
rather than in `endpoint_config`, which the transport would read as "no credential" and dial
without a `Proxy-Authorization`.

## Prompt injection (`prompt-injection/`)

Injected personas keyed by scope — `global`, one API key, or one model — each entry either a
`prompt` or a multi-turn `chat script`, prepended or appended. `GET /prompt-injection` returns the
catalog; adding `?preview` returns `{ stack }` instead, the exact resolved stack one request
would receive (it runs the same `selectPromptInjections` the dispatch path uses, so the page's
preview and request-time resolution cannot disagree). `?keyId` narrows the preview; omitting it
is a real resolution mode, not a client filter.

The dashboard page (`dashboard/src/routes/PromptInjection.tsx`) reads saved entries in three
per-scope sections — `Global`, `Per API key`, `Per model` — each with its own title, description,
and empty state, behind an `All | Global | Per API key | Per model` filter. Within a section the
list is grouped by target with an active tally per group (`N active`, or `no active entry` when
the target has none — `active` is per `(scope, target)`, so two active badges in one section are
two different keys, not a broken invariant). Two targets that render the same label are
disambiguated with a short id fragment. The Saved rows are ordered by label then target id, so
editing a row never reorders the list.

**Preview semantics.** The Stack preview is a server read of persisted state; its per-scope
toggles (`Global` / `Per API key` / `Per model`) are a **display filter only** — `visibleStack`
drops cards from the pane while the resolved stack is unchanged, and the notice says so. Two
separate lines keep that honest: `previewScopeShownSummary` describes what the pane draws
(`Showing global + per-key · per-model hidden`), while `stackScopeSummary` describes what the
request carries (`This request carries: global, per-key, per-model`) and reads the resolved
stack, not the toggles. A scope-count chip on each toggle shows the resolved count per scope.

The preview's key picker's empty option is `No key — per-key injections excluded`: the request
omits `keyId`, so the resolver never consults the key scope and the stack is `global + model`.
That is how a per-model entry is inspected without a per-key persona on top of it.

**Test.** The Test button posts a real `/v1/chat/completions` call with the selected key
(revealed server-side) and the selected model, and it writes nothing — saving first would
deactivate sibling entries and silently change which persona the router applies. It requires a
key (`TEST_NEEDS_KEY_NOTICE`: the no-key mode is a preview resolution choice, not anonymous
`/v1` access) and a model, and it applies the **saved** stack, not the editor: while the draft
differs from the persisted entry, `TEST_UNSAVED_NOTICE` says the unsaved changes are not applied.

**Editor seeding.** A draft belongs to one `(scope, target)` pair, and only a target change may
re-seed it (`shouldReseedDraft`). A catalog refetch — every mutation triggers one — no longer
overwrites the editor with the active entry, so an explicitly loaded entry survives a save
elsewhere. `loadedEntryNotice` names the loaded entry and whether the router actually applies it
(`not active (the router applies <name>)`, or no injection for that target), and
`draftDiffersFromEntry` drives the unsaved-changes notice by comparing every field a save would
send.

## Domains (`domains/`)

- **API keys** (`api-keys/`): list (hides revoked), detail, create (generated `rk_` secret or
  owner-supplied key, hashed via `hashSecret` plus an encrypted copy so share recipients can
  reuse it; secret returned once), patch, revoke (also purges admission state, so a recycled id
  never inherits admission history), and share links (a bearer token whose hash alone is stored).
  A key also carries an optional **egress binding** (`networkPoolId` → `api_keys.network_pool_id`,
  `ON DELETE SET NULL`), which is a *narrowing* constraint on top of the account's own routing:
  `acquirePoolSlot` intersects it with the candidate's pool set, so a key can never widen an
  account's egress. `null`/omitted leaves provider routing untouched, `null` on a patch detaches,
  and `undefined` leaves the column alone. Writes validate the pool through `poolLookup` — a
  tenant-scoped `NetworkPoolStore.get`, not the whole store, because this domain must be able to
  *check* a pool and never to mutate one — rejecting an unknown or foreign id
  (`network_pool_not_found`, 400; a foreign id misses because the read is tenant-scoped, so this
  route cannot probe another tenant's pool ids) and a non-`active` one (`network_pool_inactive`,
  409). The response returns the pool **id**, and the dashboard joins it against the pool list it
  already loads, so renaming a pool cannot leave a stale label on a key. A share template's pool
  is copied onto every child it mints at insert time (see `PERSISTENCE.md`), never resolved
  through the parent at request time.
- **Studio** (`studio/`): CRUD over per-tenant saved sessions (capped, messages and media
  normalized and bounded on write and read), a tenant-scoped `web-fetch` tool over
  the validated outbound network binding, plus a key endpoint that decrypts the tenant's default
  gateway key so Studio traffic flows through the real proxy path instead of a trusted-identity
  bypass.
- **Live** (`live.ts`) reads the process-local in-flight count and per-pool usage
  (`/live/in-flight`, `/live/in-flight/stream`, `/live/pools`, `/live/pools/stream`) —
  `dashboard:read` guard. The global count is process-level; pool usage is filtered by tenant
  ownership. The pool stream emits `pools` inflight snapshots and tenant-filtered `health`
  status/error transitions for the Proxy page.
  `/live/usage/stream` signals that telemetry landed for the caller's tenant, so Usage and
  Overview refetch on real activity instead of a polling timer. It carries no rows — the signal
  says *when* to re-read and the existing usage queries stay the only source of the numbers,
  which keeps one aggregation path. Published from `observability/usage-activity.ts` only after
  `TelemetryBatchBuffer.drain` commits, because a signal sent ahead of the write would make the
  dashboard refetch the pre-batch rows. A `tenantId: null` (global) write reaches every tenant
  since it can move shared aggregates; one tenant's activity never reaches another. On the
  dashboard side `lib/usage-live.ts` owns the refetch policy — which query-key prefixes to
  invalidate and the 1.5 s coalescing window — so `lib/hooks/live.ts` stays a thin EventSource
  wrapper and the policy is unit-tested without a DOM. Three prefixes are invalidated, and all
  three are load-bearing: Overview renders its latency/error/memory figures from `system.health`
  (not from `system.usage`, which only backs its Refresh button), so dropping `system.health`
  leaves the visible numbers on the 15 s poll and the page looks frozen while requests land.
  **Logs** (`logs.ts`) tail `observability/log-ring` with a `level`/`limit` read (cap 500), an
  audited delete, and an SSE stream. **Stats** (`stats/`) serves health, usage, the analytics
  surface, and telemetry events with payloads opt-in; periods are whitelisted by
  `isSupportedUsagePeriod` and client IPs are masked unless the tenant opts into `privacyMode:
  full`. The breakdown is one parametric route (`/system/usage/by-:dimension`) over
  `USAGE_DIMENSIONS` in `domains/stats/usage-periods.ts` — the same tuple the operations validator and the dashboard's dimension
  union read — so a dimension cannot be added to one layer and missed in another. The
  `client_ip` dimension groups on the stored address and masks on read; because masking can
  collapse two hosts into one display name, rows that share a masked name are re-aggregated
  rather than shown twice.
- **Audit** (`audit/`) requires `platform:admin` plus a tenant: the store filters `tenant_id = ?
  OR (tenant_id IS NULL AND platform_admin)` with an opaque `(createdAt, id)` cursor and resolves
  stored actor UUIDs to human names.

**Invariants.** Key secrets and share tokens are returned exactly once at creation; list and
detail shapes never contain them. Telemetry responses pass through `redactTelemetryValue`, and
detail payloads are never included unless explicitly requested. Live/logs/performance expose
instance-level metadata, so they use scope-only guards (`dashboard:read`, or `platform:admin`
for performance) rather than tenant scoping; the audit trail is the reverse — tenant isolation
plus `platform:admin`, since rows carry cross-tenant metadata.

## Generation (`generation/`)

The console can run image and video generation through any configured provider
whose catalog declares image/video output. It is an operator surface, not a
data-plane route: requests authenticate with the console session
(`dashboard:write` to submit, `dashboard:read` to poll and stream results) and
are dispatched with the provider's own account credential and network-pool
egress, so a generation never borrows the caller's browser identity.

- **Catalog.** `GET /generation/catalog` lists enabled models whose persisted
  `modalities.output` contains `image` or `video`. The metadata comes from the
  provider's own `/v1/models` entry: model discovery maps a `kind` of
  `image`/`video` (or an OpenRouter-style `output_modalities` array) onto those
  outputs, so a text-to-image model is never mistaken for a chat model. The
  dashboard groups the flat catalog by provider for its two-level
  provider/model picker (`lib/generation-catalog.ts`), so two providers serving
  the same model id stay separate rows.
- **Model Lab tool.** Model Lab mounts the same generation panel from a
  **Generate** button in its composer; both surfaces share the picker, task
  polling, and media proxy rather than duplicating the flow.
- **Submission.** `POST /generation/images` and `POST /generation/videos` pin
  one provider and model, pick the healthiest active account (no failover —
  retrying a generation could bill twice), and proxy the OpenAI-style upstream
  contract (`/images/generations` with `async: true`, `/videos`). Both return a
  task; the provider's `status`/`progress`/`result` are normalized into
  `GenerationImageTask` / `GenerationVideoTask`. A provider that ignores
  `async` and answers inline is accepted as a completed `sync` task.
- **Polling.** `GET /generation/images/:id` and `GET /generation/videos/:id`
  take `providerId` and repeat the upstream task read. The dashboard polls every
  two seconds while the status is `queued` or `running`, and stops at
  `succeeded`/`failed`/`cancelled`.
- **Media.** Result URLs that point at the provider's own origin under
  `/v1/media/` are rewritten to `GET /generation/media?providerId=&name=`, which
  validates the name, re-resolves the provider and streams the bytes through
  the same validated egress. External/signed URLs are passed through untouched.
  The media stream releases its pool slot when the client finishes or cancels.
- **Bounds.** Prompts are capped at 32 000 characters, `n` at 4, durations at
  60 seconds, sizes must look like `1024x1024`, submission/poll requests time
  out at 30 seconds, and media transfers at 120 seconds. Upstream 4xx statuses
  are preserved; 5xx and transport failures become 502/504 so the console never
  reports a provider rejection as a gateway configuration fault.

## CLI tools (`cli-tools/`)

Onboarding for external CLI coding agents (the assistant, Codex, Cline, …): registry metadata for the
dashboard, host-filesystem status probes, downloadable config text, and per-tenant model-mapping
persistence. The folder is a classic layered split, with `contracts.ts` holding
`ToolDef`/`ToolInjector`/`InjectorSpec` plus `TOOL_REGISTRY`.

Routes: `GET /registry`, `GET /all-statuses`, `GET /:toolId`, `GET|POST /:toolId/mappings`,
`POST /:toolId/download` (`dashboard:read`), and `POST /:toolId/apply` (`dashboard:write`,
audited as `cli_tool.applied`, invalidating the routing snapshot when it saves a remote route).

`download` and `apply` accept either a pasted `apiKey` **or** a `keyId`. A `keyId` is resolved
server-side by `secret-source.ts` to the tenant's recoverable `api_keys.key_encrypted` copy, so the
operator never has to paste a raw secret to get a config — the plaintext stays on the server and is
written only into the returned config text. A key with no recoverable copy (created before that
column existed) fails with `api_key_unresolvable` rather than silently emitting a blank token, and
resolution is tenant-scoped so one console session can never read another tenant's key.

`apply` has two independent delivery paths and reports which actually ran as `ApplyOutcome`:
`file` writes the tool's config on the host this process runs on (only reaches the CLI when both
share a machine), `remote` persists the source→target rows the gateway applies per `/v1/*` call
(needs no filesystem access, so it works with a containerised or remote gateway), `both`, and
`none` for a guide tool that has no injectable config. Reporting `none` rather than folding it
into `file` is deliberate: the UI must never claim a write that did not happen.

Status reads are host probes (`dashboard:read`) whose `ToolStatus` reports `installed`,
`configured`, settings path, endpoint, key prefix, and models. Slot mappings are validated
against the tool's `defaultModels` aliases, rejecting unknown slots and empty endpoints, then
persisted with removed slots pruned and audited as `cli_tool.mappings_saved`.

Mapping is opt-out at the tenant configuration layer, but **request-time CLI mapping is API-key
gated**: only keys carrying the `routing:cli_mapping` scope may consume these source→target rows,
and keys without it keep normal model/alias routing and are never silently remapped. the assistant family
matching is version-tolerant — a Claude mapping source such as `sonnet` resolves the same family
slot, and the persisted target remains the routed model.

A tool's mapping surface is derived from `ToolDef.mappingMode`, not from a separate flag: only a
`remote` tool (the CLI sends native model names and the gateway reroutes them) has a persisted
mapping table and a per-slot *target*; a `custom` tool writes the routed name into its own config
and has one value per slot; an absent mode means no configurable slots at all. `saveMappings`
rejects a non-`remote` tool rather than silently persisting rows nothing would consume. On the
detail page the two columns read "CLI asks for → LianRouter routes to", an empty target means "not
routed" (only routed slots are persisted), and a target equal to its source is not written.

File-based tools declare an `InjectorSpec` built by `createFileInjector` into a `ToolInjector`
(guide-only tools share `guideInjectorFor`); `INJECTORS` is built exhaustively from the registry,
so a non-guide tool without an injector fails loudly at import. Injectors merge LianRouter fields
into existing configs, reset only injected fields, and use `fs-ops.ts` as their only filesystem
surface. `injectors/CONTRACT.md` pins the house rules for new specs (`import type` for types, no
dynamic imports, merge-never-overwrite, provider name `lianrouter`), and the temp-HOME harness in
`test/helpers/cli-injector.ts` proves the full status → apply → download → reset loop in an
isolated home.

**Invariants.** Status paths never expose full secrets — only an 8-char prefix. There is no
"reveal the key" endpoint: the plaintext is resolved inside the console, used to build a config
body, and never returned on its own. `ApplyInput.apiKey` is never persisted by the CLI-tools layer. Injectors are host-scoped (one process home directory), not
tenant-scoped; only the mappings in Postgres carry a tenant boundary.

## Quota (`quota/`)

Per-account upstream quota views and lifecycle actions, built on each provider's own quota
surface (`fetchProviderQuota`) plus caching and refresh orchestration. The page is a **cache
read**: the `quota-refresh-sweep` task (implemented in `src/workers/quota-refresh-worker.ts`) keeps
cold in the background, and only a genuinely cold single-account read waits on upstream.

`GET /quota/freepi-catalog` requires tenant `dashboard:read` access and returns the bundled
catalog grouped by vendor category with approximate relative credit rates. The `served` flag
identifies the first-run bundled default only. It does not report discovery or account health.
This read uses no vendor account data or remote requests.

The route factory is split by authorisation, because that is the seam the routes already had:
`account-quota.ts` is the composition entry (`createAccountQuotaRoutes`), `account-quota-tenant.ts`
holds the tenant-scoped group (`requireTenantScope` — the caller's own accounts),
`account-quota-global.ts` holds the `platform:admin` group (`requireGlobalAdmin` — tenant-null
shared accounts), and `account-quota-shared.ts` holds only the deps type, the status list, and the
refresh-deps construction that both groups use.

`GET /quota/overview` projects tenant + global accounts with cached quota and health status, and
**never blocks on upstream**: it batch-reads every account's cache per lens and enqueues anything
missing or older than `QUOTA_STALE_AFTER_MS` on a bounded background queue, reporting `refreshing:
<count>` and a per-account `pending` flag so the client can poll fast while the fill runs. Status
flips (`active|degraded|cooldown|disabled`) invalidate the snapshot, `DELETE` also drops the
cached entry and audits `provider_account.deleted`, and the `/global/accounts*` routes are
`platform:admin`-only management of tenant-null shared accounts.

A `status` flip is dispatch eligibility, not a change in the upstream fact the cached quota
describes, so it invalidates only the route snapshot — clearing the cache blanked the card the
user was looking at. A `DELETE` still clears the entry, because nothing can make a deleted
account's quota meaningful again.

The cache (`quota-cache.ts`) is two tiers under `quota:{lens}:{accountId}` with a 300 s TTL — an
in-process `TtlCache` in front of Redis, so quota reads survive a Redis outage. The lens is
deliberately not the tenant: `quotaLens(tenantId)` maps a tenant-null (global/shared) account
onto the shared `GLOBAL_QUOTA_LENS`, since a shared account's quota is the same fact whoever asks
and keying it per tenant meant N fetches for one answer.

Refresh runs through one shared `refreshAccountQuota` (`quota-refresh.ts`) so the single, bulk,
global, background, and sweep paths cannot drift: resolve the credential through the refresh-aware
path (`resolveCredential`, so OAuth tokens refresh before use), call `fetchProviderQuota` (or a
synthetic `missing_credential` result), then `setCachedQuota` under `targetLens(target)` —
**including failures**, because the error view ("credential expired", "quota unsupported") is
itself what the page must render and caching it stops every page open from re-hitting a provider
that just refused us. `recordAccountCheck` never touches `status` or `consecutiveFailures` —
dispatch health owns those, and a manual check only reports.

**Invariants.** Every non-global route is tenant-scoped (`requireTenantScope`) and global routes
require `platform:admin`; account ids outside the caller's tenant simply miss (404), including in
bulk operations. Credentials are resolved server-side and never echoed, and quota responses carry
plan/window metadata only. Stale quota can never outlive the account state it describes: deletes
clear the entry, and the 300 s TTL bounds everything else.

**Daily check-in trigger.** `POST /accounts/:id/checkin` claims the free daily credit grant for one
buddy-family account (`workbuddy`, `cb`, `cbcn` — a Tencent billing-meter pair) and is what the Quota
page's toolbar **Check in all (N)** action fans out over, with a bounded worker pool (four at a time,
capped at 50 matching accounts so one click cannot become thousands of upstream calls). Each card
carries a provider-id badge (CodeBuddy vs CodeBuddy CN vs WorkBuddy) so two same-looking accounts on
one grid cannot be confused, and the underlying request uses each provider's own origin and CLI/IDE
identity. The per-card labelled pill was removed once the toolbar action covered the same task. Anything else answers `checkin_unsupported`. It requires
`dashboard:write`, resolves the credential through the same
refresh-aware path as quota, and forces the status probe (`forceClaim`) while bypassing the sweep's
once-per-day ledger — the upstream stays idempotent, so a duplicate claim answers `already_claimed`,
never a double grant. The judge reads the response envelope before the HTTP status: the CN facade
answers a duplicate claim as HTTP 400 with code `10001` (the intl/WorkBuddy facades use `1001` and a
2xx), and treating that status as fatal reported a successfully claimed day as a check-in failure. Success answers the state plus credit (and streak on buddy) with a human
message; only the `error` state is a 502. Tenant scoping matches every other account route: foreign
ids miss with 404.

**Claimable campaigns (ZCODE start-plan).** `GET /accounts/:id/claims` lists the time-boxed
campaigns a start-plan account can claim, and `POST /accounts/:id/claims` (body `{planId}`) claims
one. Both are `zcode`-only: every other provider answers `supported: false` on the read and
`claim_unsupported` on the write, because claiming is a start-plan concept, not a general billing
one. The read merges the two surfaces that advertise a campaign — `billing/preview` (billing) and
`marketing/touch` deliveries whose buttons carry a `claim_zcode_plan` action (banner) — because
neither is authoritative alone: a preview that answers nothing does not hide a banner campaign, and
a failed marketing read does not discard the preview list. Read failures ride back in `errors` so a
short list is never mistaken for "nothing exists". The marketing walk is depth-bounded and defensive:
deliveries are untrusted, arbitrarily nested JSON.

Claiming posts one `plan_id` and is **captcha-gated upstream** for the campaigns that matter: a
request without a solved challenge answers `400 {"code":3007,"msg":"captcha verify failed"}`
(verified live). That gate is its own outcome — `409 claim_captcha_required` — not a generic
failure: the campaign is real and the credential works, and the only way to finish is the ZCode
desktop app, so presenting it as a retryable error would send the operator in circles. A claimed
campaign invalidates the account's quota cache (the grant is what the quota page renders) and is
audited as `provider_account.recovered` with reason `plan_claimed`. Both routes require
`dashboard:read`/`dashboard:write` and are tenant-scoped like every other account route.

**Activity report.** `POST /accounts/:id/activity-report` is the sibling growth leg the Quota
page's growth pass calls, covering the same buddy family. It requires `dashboard:write`,
resolves the credential through the same refresh-aware path, and shares the check-in day marker so
the report cannot fire without a claim in the same pass. Because the upstream scores the event by
uid, an OAuth credential is required: a non-OAuth account answers `report_requires_oauth`; an
upstream failure is `report_failed` with a 502.
**Xingchi code redemption.** `POST /quota/xingchi-redeem` requires `dashboard:write` and a tenant-owned vendor session id. It uses only that session’s stored, unexpired access token (no refresh-token rotation), sends one bounded server-side `POST https://xingchiapi.com/api/v1/redeem` with bearer auth, rejects redirects, and returns an allowlisted result with a local static message. The vendor page URL is `https://xingchiapi.com/redeem`; the public SPA resolves its relative POST path against its `/api/v1` client base. No live redemption calls are made by this feature’s tests. Redeem is separate from the Dedicated-only dialog, which shows on-demand vendor-reported quota, not topbar-verified currency; ASTRA model context/output/capability metadata is unchanged.
**Xingchi browser key creation.** The quota control plane also owns `POST /quota/xingchi-key-creation-flows` (start), `GET`/`DELETE /quota/xingchi-key-creation-flows/:flowId` (poll/cancel), `GET /quota/xingchi-key-creation-flows/:flowId/options` (live vendor groups), and `POST /quota/xingchi-key-creation-flows/:flowId/keys` (create then save one provider account). Every route requires `dashboard:write`, a non-null tenant, and a loopback socket peer from the listener's observed peer address; tenant and initiating console-user identity come from the access resolver, never the request body. The browser opens a new visible Chrome app window with an isolated temporary profile; the operator signs into the fixed vendor site manually. Only that flow's token, captured on the exact vendor origin and validated against its profile endpoint, may query available groups or create a key; stored Xingchi account sessions are not consulted.

Groups/categories come from the flow's live vendor session, filtered by the vendor's platform taxonomy; returned group multiplier is the only rate information asserted by this integration. Key creation accepts the vendor-supported name, group, optional custom key (a literal string), IP whitelist, quota, expiry-days and 5h/1d/7d USD rate limits. The vendor credential is captured only in memory, encrypted by the canonical provider-account store, and never returned in the flow response; `complete` is reported only after account persistence succeeds. If persistence fails, the flow revokes only the newly created vendor key id. Create is single-shot; uncertain POST outcomes are reconciled rather than retried. Flow IDs are short-lived, tenant/user-bound process state and never durable credentials. This capability is loopback-only and requires the listener's observed TCP peer; forwarded headers are not used for that check. Local verification covers the focused route/browser contracts and a disposable PostgreSQL canonical-store encryption round-trip. The manual browser smoke launched the isolated login window and cancelled it without signing in; a real user sign-in was not exercised.

**Tenant-owned Xingchi registration.** `POST /quota/xingchi-key-creation-flows` accepts login, register (email/password/confirmation), or saved_session (vendorSessionId). Registration opens the fixed official page with server-owned attribution and prefills only the three credential fields; the operator solves the challenge and submits. No challenge interaction is automated. `verification_required` means the official email-verification page is active, not a connected account. Ready follows vendor-token validation and encrypted tenant-session persistence. Passwords are not stored by LianRouter. The official page/network can inspect its own destination and data; attribution is not a cryptographic secret.

`GET /quota/xingchi-vendor-sessions` lists sanitized tenant identities, including needs_login for expired access. `xingchi_vendor_sessions` holds encrypted dashboard access/refresh tokens separately from inference accounts; migration 0035 adds this table and the provider-account vendor-session link. The canonical account store verifies tenant ownership and copies the verified email on key creation. Balance, statistics, manual check-in, and automatic check-in have tenant-session paths. The balance path for new identities does not borrow legacy global snapshots or write tenant data to host-global files. The legacy file-based route remains for older installations. The Telegram action is a fixed authenticated server redirect with no-store and no-referrer headers, not a caller-provided destination.

**Import existing Xingchi keys.** `GET /quota/xingchi-vendor-sessions/:sessionId/keys` returns safe candidate metadata only (`id`, `name`, `importable`). `POST /quota/xingchi-vendor-sessions/:sessionId/import-keys` requires `{keyIds:string[]}`; empty bodies, empty selections, duplicates, forged IDs, and unbounded selections are rejected before any local write. It re-fetches the selected tenant session's official vendor list, validates every requested ID, and imports only explicitly selected candidates. The route requires the existing observed-loopback/dashboard-write guard and a tenant-owned saved vendor session. It lists only the official vendor `GET /api/v1/keys` endpoint, at most twenty pages of one hundred keys with a 15-second per-request timeout, rejecting repeated identities/pages before writes. It never creates, revokes, or deletes vendor keys. Only conservative full-value `key`/`api_key` candidates are saved through the canonical encrypted provider-account store, linked to the selected vendorSessionId; known masks/truncation/control characters are unavailable. Existing credential conflicts become duplicate results; individual storage failures do not erase successful imports. Results contain counts and sanitized names/statuses only. `routingRefreshWarning` explicitly reports cache invalidation failure after durable imports. Candidate full-secret availability depends on the vendor response; masked candidates are never imported.

Reconnect starts a flow bound to one existing tenant vendor-session id; the verified browser email must equal the selected session email before the same row is refreshed. A mismatch returns `identity_mismatch` without persistence. `DELETE /quota/xingchi-vendor-sessions/:sessionId` deletes only that local session and clears its account links; imported inference keys/accounts are preserved, and vendor-side keys are never changed. Deletion is rejected as `session_busy` while that saved identity is importing or reconnecting.

**Batch account import with sessions.** `POST /quota/xingchi-accounts/batch` takes `{accounts:[{apiKey,accessToken?,refreshToken?,label?}]}` (1–100 rows) under tenant `dashboard:write`. Each row is a triple: the `sk-` key routes inference, while quota, balance, and check-in answer 401 without the dashboard session, so the access token is validated against `/api/v1/user/profile` and the saved vendor session is bound to the created account in the same write — the same foreign-key link the interactive "Link session" dialog produces. A rejected token does not lose the key: the account is created key-only and the row reports `session_rejected` with the vendor's reason. Duplicates are counted (`provider_account_duplicate`), a single bad row never aborts the batch, and discovery plus snapshot invalidation run once at the end so the first prompt works without pressing "Fetch models". Unknown fields on a row are rejected rather than stripped, because `{apiKey, api_key}` silently importing the wrong one is worse than a 400.

## Settings (`settings/`)

`GET /settings/runtime` returns the `RuntimeSettingsResponse` enumerated below, with missing rows
mapped to safe defaults (detailed, bounded, masked). `PATCH /settings/runtime` validates
the enums and the concurrency limit (positive integer or `null` to clear), applies a JSONB merge
upsert (`preferences || patch`), bumps the settings revision, and audits `settings.runtime.updated`,
with errors omitting details. Hot paths read narrower slices than the whole row:
`getTenantConcurrencyLimit` feeds the admission service, and the observability store masks client
IPs unless `privacyMode` is `full` (fail-closed: any read error masks).

- `redisModeActual` is environment-derived and read-only; Redis mode is a deployment decision
  (`REDIS_MODE`), so there is no operator-intent counterpart to set.
- `tenantConcurrencyLimit` (default `null`) is the per-tenant admission cap, `null` meaning
  unlimited, read on the request path.
- `thinkingNormalizationEnabled` (default `false`) normalizes provider thinking blocks;
  `responsesReasoningSummary` (default `detailed`) maps effort for the Responses surface.
  `telemetryPayloads` (`bounded` | `none`, default `none`) controls whether short-lived request/response
  bodies are retained for Usage inspection; metadata is always stored, payload capture is opt-in.
- `privacyMode` (`masked` | `full`, default `masked`) makes full client-IP display an explicit
  opt-in, and every reader fails closed to masked.
- `rtkPruneEnabled` and `ponyTailEnabled` (both default `false`) opt into request
  compression. Their `rtkPruneLevel` / `ponyTailLevel` strengths accept `lite`,
  `full` (default), or `ultra`. RTK shortens bulky successful tool-result text;
  PonyTail appends a minimal-change directive without replacing system text.
  These tenant-scoped preferences apply to canonical requests before provider
  dispatch on Local and VPS. Compression can discard useful context or bias
  answers; the Overview warns while either transform is enabled.

Writes merge so concurrent PATCHes to different keys do not clobber each other, then
`bumpSettingsRevision()` notifies in-process consumers; the merge only touches whitelisted keys,
so a patch can never inject arbitrary settings. `UpdateRuntimeSettingsRequest` *is*
`ConsoleSettingsPreferences` — the persisted JSONB bag — so the request type, the operations
validator, and the stored shape are one declaration. Adding a preference needs the field on that
bag plus five coordinated edits: the field on `RuntimeSettingsResponse`, the `runtimeUpdateBody`
Elysia schema (whose literal unions project the `RESPONSES_REASONING_SUMMARIES` /
`TELEMETRY_PAYLOAD_MODES` / `PRIVACY_MODES` tuples through `literalUnion`, so they cannot fall
behind the tuples), the mapping in `mapRuntimeSettingsRow`, the whitelist assignment in
`DrizzleRuntimeSettingsStore.update`, and the per-field validator in
`createRuntimeSettingsOperations.update`.

## Backup and restore (`backup/`)

`GET /backup/export` streams a JSON payload as a download and `POST /backup/import` restores one,
auto-detecting whether the file is our own backup (`app: "lianrouter"`) or a router export. Both
re-authenticate the operator's console password rather than trusting the session alone: an export
is the entire configuration in the clear — every provider credential and API-key hash — and an
import replaces it, so a stolen session cookie must not be enough to walk away with the secrets or
overwrite them. The body bound (`MAX_BACKUP_BYTES`) is enforced from `content-length` before the
JSON parse, because the point of the limit is to not buffer an unbounded file.

**Two sections, and the split is the point.** `config` holds the rows that decide where traffic
goes and with which credential; `telemetry` holds per-request metadata plus durable lifetime
account/API-key totals. `telemetry_payloads` — captured prompt/response bodies — is deliberately
never exported and never restorable. A backup is a file that gets copied around, so bodies stay out
of it; a backup is therefore **not** a substitute for a database dump. Export is plain JSON at the
operator's explicit request, so the file is as sensitive as the database and both the layer doc
and the dashboard copy say so.

**A restore only ever touches the restoring tenant's own rows.** `ownershipOf` (`contracts.ts`)
declares, per table, which rows belong to a tenant — `direct` (a `tenant_id` column), `viaParent`
(the row belongs to whoever owns the row it hangs off), `authored` (a table that mixes the
tenant's rows with shared ones, separated by a `source` marker the boot seeder stamps), or `self`
(the tenant row). A table added to `CONFIG_TABLES` without an owner throws instead of being
cleared. Shared rows — the built-in catalog, stored with `tenant_id IS NULL`, and every other
tenant's rows — are outside the restoring tenant's reach; the built-in catalog is not carried in a
payload at all, because the build re-supplies it on boot (`seedBundledProviders` /
`seedBundledModels`).

**Restore modes differ, and the difference is load-bearing.** `config` is replaced for tables
whose every non-tenant row is a shared row the payload re-ensures anyway; a table that mixes in
other tenants' rows, or rows the payload legitimately omits, is `upsert` and never deleted.
`telemetry` is **merged, never deleted**: importing history must not remove rows already present.
Raw events deduplicate by `(tenant_id, request_id, created_at)`. Lifetime totals insert only when
their `(tenant_id, identity_type, entity_id)` is absent, so re-importing an older backup cannot
lower counters already accumulated in the destination. The tenant row is upserted and never
deleted — every tenant-scoped table cascades from `tenants`, including `telemetry_events` and the
console session tables, so replacing it would erase the history this feature preserves and log
every user out.

Legacy monitor/setup link rows are normalized to inactive enrollment rows during
validation, so importing an older backup can never reactivate those public bearer URLs.

**An empty array describes nothing.** A payload naming a table with zero rows must not be read as
"delete everything here" — a config-only file carrying `provider_accounts: []` (a router export
with no connections, an export taken before any account existed) once emptied the tenant's
accounts that way. Clearing happens only for a table the payload actually carries rows for; a
table the payload does not mention is left completely alone, so a partial import cannot empty what
it happens to omit. Restoring a file's silence as a deletion is the failure this rule exists to
prevent.

Every write happens in **one transaction**, and nothing is written until the whole payload
validates: validation resolves every table and column against the live schema, so a stale or
hostile file fails with the offending name and the database is untouched, and a mid-restore SQL
error rolls back rather than leaving half a configuration. A row that carries a `tenant_id` is
checked against the restoring tenant before any write, so a payload lifted from another deployment
fails loudly instead of writing rows that belong to a different tenant; the tenant id comes from
the caller's access decision and never from the request body.

**A committed restore invalidates the route snapshot.** A restore replaces the rows that decide
where traffic goes — providers, models, aliases, and combos among them — so the cached snapshot
describes a catalog that no longer exists the moment the transaction commits. `createBackupRoutes`
therefore calls `snapshotInvalidator.invalidate()` after a successful restore, the same epilogue
every other routing-visible write runs (see "The mutation epilogue" above). Without it the data
plane keeps dispatching the pre-restore routing — a combo whose members were edited still resolves
its old members — until some unrelated console write happens to invalidate. A restore that throws
invalidates nothing, because nothing was committed.

**Restored history and the retention sweep.** `LIANROUTER_TELEMETRY_RETENTION_DAYS` (default 30)
feeds `pruneTelemetry`, so history older than the window is deleted on the next sweep — including
rows a restore just brought back. Retention is left alone (it is a deployment decision), so the
import report and the UI state this plainly rather than letting a successful-looking restore
quietly empty on the next sweep. The export is the real durability story: a backup taken now
preserves history beyond the window, and the operator can keep re-importing it.

`nine-router.ts` converts a router's own database export into a native payload. Two rules shape
it: **never guess** — a provider id with no counterpart is reported as skipped with a reason
rather than mapped onto something that merely looks similar, because silently attaching a
credential to the wrong provider is worse than dropping it — and **never drop silently**, so
everything not imported appears in `skipped` or `warnings` and the report is a complete account
of the file. Credentials are re-encrypted with this instance's key; the router's stored form is
not ours, and a credential is never persisted in the clear.

## Share (`share/`)

API-key rows have two modes. A personal key has an authentication hash and may be used directly;
a share template has no hash or recoverable secret, so it can never authenticate. Only an active
share template can mint an enrollment link. `share-store.ts` stores a SHA-256 token hash and the
`enroll` kind; the bearer token is returned once with a URL built from the authenticated request
origin.

The public `/share/:token` page is served by the single dashboard index. Its `/data` response
contains the template policy, resolved model metadata, and combined usage across every child key
issued by that parent template; it never contains a parent or child credential. The aggregate is
scoped by both tenant and parent id, includes durable request/token totals, a seven-day
retained-telemetry series, top models, and recent request metadata, and excludes the parent key
itself plus children from every other template. Client IPs are always masked on this
unauthenticated surface even when the tenant allows full IPs to authenticated administrators. The
`POST /share/:token/issue` endpoint generates one child key for the client identity resolved
through the trusted proxy boundary. The child copies the parent's scopes, limits, allow/deny lists,
and model prefix.
Only the hash is persisted; plaintext is returned once to the recipient. A database partial unique
index enforces one active shared child per canonical client IP globally, including concurrent
enrollment attempts through different parents.

The owner-side Share page lists child-key prefixes and aggregate hits, errors, tokens, and masked IP
addresses. It polls metadata-only telemetry, shows top models and recent request details, and obeys
the tenant's client-IP privacy preference. Lifetime per-key totals are maintained in
`telemetry_usage_totals`; model breakdowns and request details use retained telemetry and never
include payloads or credentials.

Revoking a share template or converting it back to personal mode atomically revokes every child and
deactivates its enrollment links. Child keys cannot be edited through the personal-key form; owners
revoke them from the Share page. Revoking one child releases its canonical IP for a future
enrollment. Public responses are `no-store` and carry the locked-down API CSP, frame protection,
`nosniff`, and `no-referrer`.

## Remote Support (`remote-support/`)

Overview consolidates tunnel controls into one Local-only Remote Support card.
`GET /capabilities` reports the server deployment mode and whether the caller can
manage remote support. The default mode is `vps`; only explicit
`LIANROUTER_DEPLOYMENT_MODE=local` enables the service. The Local launcher and
`dev:local` supply that value. This is a server-side restriction, not CSS hiding:
VPS rejects remote-support requests and does not probe or start tunnel agents.
The old `/tunnel*` routes and Gateway Endpoint toggle are removed.

`GET /remote-support` reads actual publisher state. `POST /remote-support/start`
accepts `{tool: "cloudflared" | "tailscale"}`; `POST /remote-support/stop` stops
only resources owned by this gateway. Host-wide tunnel management requires a
tenant-bound platform-admin console decision, not an ordinary tenant API key.
Existing console CSRF and mutation limits still apply.

Neither publisher is installed automatically. Missing executables, Tailscale
login/serve readiness, and launch failures are reported to the operator.
`LIANROUTER_CLOUDFLARED_BIN` supports an explicit executable path.
Cloudflared quick tunnels are gateway-owned and end with the gateway process;
Tailscale background serving can survive restart and is checked against the
recorded owned handler before being stopped. Unrelated Tailscale handlers are
not reset. A verified active address becomes the effective public base URL for
enrollment/share links; stop or exit clears the live override.

Configure `TRUSTED_PROXY_CIDRS` for the actual forwarding peer so remote clients
are not recorded as loopback. Public cloudflared URLs expose the gateway to the
Internet; Tailscale Serve uses the operator's private tailnet.

## Update (`update/`)

`GET /update` reports whether this install can be updated and what the launcher
last saw; `POST /update/start` asks the launcher to begin. Reads take
`dashboard:read`; the start takes `dashboard:write` and audits
`settings.update.started` with the current version as the target and the offered
version in `detail`.

**Sidebar check.** The button beside the gateway version explicitly calls
`POST /update/check`. GitHub Releases supplies the latest compatible version
and bounded plain-text release notes. A newer release changes the button to
**Update**; hover or keyboard focus exposes the notes. Installing still uses
the existing confirmation, verified download, replacement, and restart flow.
Checks also work without a launcher, but a manually started gateway cannot
install itself. Check failures are errors, never claims that it is up to date.

**The launcher is the only writer.** The gateway cannot install an update: it
does not own its binary, it cannot replace a file it is executing, and it is
stopped in the middle of the operation. The launcher owns the install tree and
the supervisor, survives the gateway being stopped and replaced, and publishes a
loopback control plane in `<installRoot>/run/control.json` (`{port, pid,
startedAt, token}`, mode `0600`). The launcher injects
`LIANROUTER_LAUNCHER_HOME` into the gateway child; this domain reads that
variable, reads the handshake, and calls
`http://127.0.0.1:<port>/update/state` and `/update/start` with
`x-lianrouter-control: <token>`.

**The token never reaches the browser.** It exists so that reaching the port is
not the same as being allowed to command the launcher, and it stays inside
`launcher-client.ts` — no response in this domain carries it. The handshake is
re-read on every request and never cached: the launcher mints a new port and
token per boot, so a cached pair would outlive a launcher restart and dial a
socket nobody owns. A missing env var, a missing file, a malformed field, or an
unreachable port all collapse to `launcher: false` rather than an exception —
"no update control" is a state the dashboard renders, not a failure it reports.

**Progress survives a gateway restart.** An update stops the gateway, replaces
the binary, and starts it again, while the launcher keeps running. The console
tab that reconnects afterwards would otherwise see a fresh process with no
memory of the update it was watching, so the launcher keeps the snapshot, the
last progress frame, and a `running` flag in its own memory and serves them from
`GET /update/state`. A second start while one is running is refused with
`409 update_in_progress` instead of racing the install; a start with no launcher
is `503 launcher_unavailable`; a launcher that answers anything else is
`502 launcher_error` carrying its own message.

The wire shape is the dashboard's contract:

```json
{ "launcher": true, "current": "2.0.0", "latest": "2.0.5", "available": true,
  "notesUrl": "https://…/releases/tag/v2.0.5", "publishedAt": "2026-10-20T10:00:00Z",
  "running": false, "progress": null }
```

`latest`, `notesUrl`, `releaseNotes`, and `publishedAt` are absent or `null` when
unknown. `launcher` reports install capability, independently of release discovery.
`progress` is `null` or `{ phase, percent, message, bytesReceived, bytesTotal, error }` with the three
trailing fields `null` when absent. `phase: "error"` carries the reason in
`error`.

## Automation control plane (`automation/`)

Two tenant-scoped domains under the console API, both mounted from
`domain-registration.ts` with `accessResolver` + `auditRecorder`. Reads require
`dashboard:read`, writes `dashboard:write`.

**`report/` — CodeBuddy growth-activity report.**
`GET /automation/report/accounts?providerId=cb` returns the provider's accounts
with counts and the saved schedule; `POST /automation/report/hit` fires N unhit
accounts; `GET|PUT /automation/report/schedule` reads and replaces the recurring
schedule. Bookkeeping lives in `provider_report_hits` (one row per account, so
`hit_at` survives a later failed attempt) and `provider_report_schedule`.

The schedule is not a second timer: `quotaRefreshSweep` calls
`reportSchedulePass` after its quota waves, and each due row runs the same
`runReportPass` the manual button uses, so the two cannot diverge in eligibility
or pacing. It runs *after* the waves because the report endpoint punishes a
burst — the pass posts sequentially by design.

**`appeal/` — banned-account appeal.** The health classifier marks a ban by
setting `last_error_category = 'policy_blocked_banned'`; this domain adds the
bookkeeping and the action. `GET /automation/appeal/accounts` lists only those
accounts, `POST /automation/appeal/send` appeals up to 100 sequentially with a
250 ms gap (`cb_appeals` holds one row per account), and
`POST /automation/appeal/recheck` derives the verdict.

The upstream never reports a verdict — `POST {base}/v2/feedback` answers only
`{"code":0,…,"data":{"feedback_id":N}}`. So the recheck judges an appeal by
whether the account works again, through the same `probeModel` live traffic
uses: a successful probe proves acceptance and puts the account back in rotation
via `recoverAccount`, and a still-restricted probe past
`APPEAL_DECLINE_AFTER_MS` (24 h) marks it declined. `verdict IS NULL` means
undecided, not "no".

## How to extend

- **New console domain:** DTOs + `Store` interface + operations + routes in
  `domains/<name>/contracts.ts`, a `store.ts` behind a narrow interface, registered in
  `domain-registration.ts` with `accessResolver` + `auditRecorder` + `snapshotInvalidator` where
  the mutation affects routing.
- **New provider surface:** extend `providers/catalog/` or `providers/detail/`, never bypassing
  the `Drizzle*Store` boundary. New operations follow the `create*Operations` factory shape
  (`access` first, `requireTenantScope`/`requireGlobalAdmin` up front) and new routes the
  try/`errorResponse` wrapper; a login-capable provider needs an `OAuthLoginClient` in the
  provider registry — the OAuth routes resolve clients dynamically, so no route changes are
  required.
- **New read-heavy resource or live feed:** mimic `stats/` — DTOs and
  `create*Operations`/`create*Routes` in `contracts.ts`, Drizzle aggregation in `store.ts` behind
  a narrow store interface, period/cursor validation up front. A live feed reuses
  `domains/sse/routes.ts`
  (`createConsoleSseStream` + `consoleSseResponse`) on the `live.ts`/`logs.ts` pattern: guard,
  send the snapshot, return the subscriber teardown.
- **New alias/combo rule or transport kind:** `routing/model/contracts.ts` beside
  `aliasCycleExists`/`targetResolves`, persisted in `routing/model/store.ts` behind
  `ModelRoutingStore`. A
  new `TransportKind` needs a `validateTransportConfig` case (exhaustiveness is compile-time
  checked), a `deriveKind`/`splitEndpointConfig` mapping in `routing/pools/store.ts`, and
  `network/pool`
  agent support.
- **New CLI tool:** a `ToolDef` in `TOOL_REGISTRY`; file-based tools add a spec per
  `injectors/CONTRACT.md` and register in `FILE_INJECTORS` (module-private in
  `injectors/driver.ts`, surfaced via the exported `INJECTORS` map; guide-only tools need no
  injector code, and the registry stays presentation metadata only).
- **New quota action or share data:** reuse `refreshAccountQuota` (provider-specific parsing
  belongs in `src/providers/quota/`); account controls expose the stored per-account concurrency
  override beside the same account's today and lifetime usage totals. Share activity is shaped by
  `share-usage.ts` from retained metadata plus durable lifetime aggregates, with raw payloads and
  credentials excluded.
