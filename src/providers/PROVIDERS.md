# Providers

`src/providers/` is the single authority for every upstream LLM provider LianRouter can route to: provider
identity and base URLs, the lazy capability registry, the shared OpenAI-compatible dispatch path, credential
envelopes, model definitions, usage normalization — plus four capability subsystems (`authentication/`,
`quota/`, `discovery/`, `operations/`) and every per-provider wire/OAuth/quota implementation
(`integrations/`). Routing, console, and telemetry consume providers only through the registry and the
operations services here; nothing else hardcodes a provider host, model list, or OAuth flow.

## Layout

```text
src/providers/
  provider-metadata.ts    identity: bundled IDs, base URLs, JWT verification, upstream sanitizers
  provider-registry.ts    contracts + runtime: ProviderModule, ProviderAdapter, ProviderRegistry, credential resolution
  default-registry.ts     wiring: PROVIDER_CAPABILITIES map + BUNDLED_PROVIDER_MODULES + createDefaultProviderRegistry()
  compatible-adapter.ts   shared OpenAI-compatible dispatch (BaseProviderAdapter template lifecycle)
  credential-envelope.ts  TokenEnvelope + unwrapProviderToken (adapters never emit "Bearer Bearer")
  model-definition.ts     static catalog shape: defineModel, manual-model defaults
  reasoning.ts            canonical reasoning-intent → per-wire reasoning payload helpers
  usage.ts                usage home: normalizeUsage, usageFromProvider, repriceUsage, wire encoders
  authentication/         OAuth kit every per-provider login client builds on
  discovery/              model probing: discovery contract, /models fetcher, non-OpenAI rosters,
                          offline billing catalog, sync service
  operations/             runtime glue: seeding, caches, version resolution, health, credentials, deadlines
  quota/                  quota kit: one result shape, dispatch, connectivity probe, declarative window engine
  integrations/           one module (or directory) per provider: adapters, OAuth, quota, CLI-version quirks
```

## Registration: metadata × capabilities × lazy import

Three layers combine in `default-registry.ts: BUNDLED_PROVIDER_MODULES`, then `createDefaultProviderRegistry()`
→ `toRegistration()` → `ProviderRegistry.register()`.

1. **Metadata** (`provider-metadata.ts: RAW_BUNDLED_PROVIDER_METADATA`): `id`, `displayName`, `baseUrl` are
   the only required fields. Optionals: `wireFamilyDefault` (default `chat`; `messages` for
   `anthropic`/`claude`, `responses` for `codex`), `requiresAccount` (only `opencodeft: false`),
   `defaultBypassProxy` (no bundled provider sets it today; the field remains for one that must
   always dial direct), `credentialUrl` (only `groq`), `jwtVerification` (only `grok`).
   `providerBaseUrl()` is the single declaration of origin; `providerUpstreamHost()` carries the SSRF
   binding, so dispatch needs no second map. For `opencodeft` the origin is overridable at
   deployment time through `LIANROUTER_OPENCODEFT_BASE_URL` (read via `resolveOpenCodeFtBaseUrl()`).
   Unset is the supported configuration: the free gate is a request-side predicate that
   `buildOpenCodeFreeHeaders` + `ensureFreeAgentRequest` already satisfy in-process, so direct
   dispatch passes the gate and a bridge is **not** required. The override exists only for a deployment that
   deliberately routes through a local CLI bridge, which is lossy — it flattens message content to
   text and drops `tools`, so vision and tool calls declared by the catalog stop working. A DB
   `base_url` on the bundled row is not an option — custom rows only, and
   `registerByokProviders()` rejects bundled-id collisions at boot.
   **The fingerprint is not the limit.** Measured against the live endpoint with the adapter's own
   captured request bytes: a correct fingerprint returns `429 FreeUsageLimitError` from a
   quota-spent source address — the gate passed and the refusal is the allowance, not the
   fingerprint. A malformed `x-opencode-session` returns `403 FreeTierError`, and a `user-agent`
   below `1.18.0` returns `426 UpgradeRequired`.
   > **Koreksi.** This paragraph previously read "a correct fingerprint returns `200` and a real
   > stream". No `200` was observed from the measuring address on 2026-10-25 — every correctly
   > fingerprinted request landed on `429` — so the gate-pass evidence is the `429` itself, and it
   > says nothing about whether generation succeeds. The `403` and `426` halves stand.
   Separately, the free tier's *allowance* cannot be keyed on a credential — this
   provider is `requires_account: false` and sends the literal `Bearer public`, so there is no
   account identity to key on and no account to fail over to.

   **The gate predicate, exactly (measured 2026-10-25).** It is application-layer. A capture of the
   real client plus controlled probes showed all four conditions are required on
   `POST /zen/v1/chat/completions`:

   1. `user-agent` of `opencode/<semver>` at or above `1.18.0`; below that the answer is `426
      UpgradeRequired` ("OpenCode 1.18.0 or newer is required to use the free tier").
   2. `x-opencode-session` matching `^ses_[0-9a-f]{12}` — lowercase hex, exact length.
   3. `stream: true` as a JSON boolean; a string `"true"`, `false`, or an omitted field is refused.
   4. Body shape: a `tools` entry named exactly `read`, **or** a `system` message containing both
      `You are a title generator. You output ONLY a thread title` and `Never use tools`.

   Not required by the probes that passed: `authorization`, `x-opencode-client`, `x-opencode-project`,
   `x-opencode-request`, `x-opencode-session-id`, `accept: text/event-stream`, cookies, any
   attestation or HMAC — the four conditions above were sufficient with none of them varied into a
   requirement. TLS is not part of it either — the real client's own inference traffic went
   out HTTP/1.1 (`alpn=http/1.1`) and still passed through a TLS-terminating proxy, and an HTTP/2
   client got the same `403`. Path scope is untested: only `/zen/v1/chat/completions` was probed.

   **`403` vs `410` is the whole roster test.** `403 FreeTierError` means the gate *accepted* the
   model id — it proves nothing about whether the model still exists. `410 ModelDeprecated` is the
   tombstone: the id is gone. The
   published roster is `GET /zen/v1/models`, which is unauthenticated — it answered `200` with 85
   ids including with zero headers — and is the only place to read what upstream publishes; it can
   lag the serving path, so a row missing from it is not automatically dead, but a row present in it
   is not automatically alive. Generation is the only proof. Probe a candidate by dispatching once
   and reading whether output comes back, not by checking its HTTP status on the gate.
   Measured on 2026-10-25 by generating once per id through the real `opencode.exe` 1.18.34, the
   roster is nine rows: `big-pickle`, `mimo-v2.6-flash-free`, `beam-free`,
   `deepseek-v4.1-flash-free`, `glm-5.3-flash-free`, `nemotron-3.5-super-vl-free`,
   `nemotron-3.5-lightning-free`, `nemotron-3-ultra-free` and `flint-40b-free` all generate.
   Five ids were removed on that evidence: `minimax-m3.1-flash-free`,
   `muse-spark-1.2-contributor-free` and `muse-spark-1.3-contributor-free` answer `410
   ModelDeprecated`, and `union-alpha` answers `400` "Model is unavailable" on both
   `/chat/completions` and `/messages`. `longcat-2.5-preview-free` passes the gate but was never
   proven to generate, and it is retired as unverified rather than dead — unknown is not alive.
   `union-alpha` was the free tier's only Messages model, so `opencodeft` no longer declares that
   wire family: a declared family with no row behind it makes the adapter accept a Messages
   candidate and post an Anthropic-shaped payload at a route nothing on this catalog serves. The
   `responses` family stays declared — a served wire without a current row, which is a different
   fact from an unimplementable one.

   **The free-tier allowance is keyed on the source address.** A spent address answers
   `FreeUsageLimitError` (`429`) no matter which `x-opencode-session` it is given; an unspent one
   answers `200` for a reused handle and a freshly minted one alike. Rotating the proxy is therefore
   what changes the quota, and the pool is the unit of that rotation. Production telemetry (24h and
   all-time) was reported as: real client traffic to this provider produced **zero** 429s while
   every one of the recorded `FreeUsageLimitError` events came from the console's model-probe path,
   which is what burned the addresses.
   > **Unverified as of this change.** That telemetry read could not be re-measured here — the
   > production database was not reachable from this workspace, so the claim above stands as a
   > previously reported observation, not a measurement made by this change. What *is* established
   > from source is the mechanism it depends on: `probeModel` dispatched a real completion per
   > call, `probeAllModels` called it once per model, and the probe path cools the pool on the
   > resulting 429. Re-measure before repeating the zero-429 claim as current.
   **The session handle is an identity, not a quota key.** `stableOpenCodeSessionId` keys
   `x-opencode-session` per `(credential identity, egress)`. That is correct on its own terms — the
   handle carries prompt-cache affinity and is the identity upstream attributes a request to, so two
   tenants, two accounts, or two exits must not present the same one. The previous key resolved to a
   single constant (`opencode:default`) for every dispatch — `credential.secret` is a `Uint8Array`
   and the old key only accepted a `string`, so even two distinct paid accounts collided — and
   fixing that is worth keeping. It does **not** buy quota: a fresh handle from a spent address is
   still refused. `invalidateOpenCodeSession` retires the handle on the structured
   `FreeUsageLimitError` (`details.freeTierAllowanceExhausted`) as hygiene, not as a remedy; a bare
   429 or a 5xx leaves it alone. Worst case the session map holds `MAX_STABLE_SESSIONS` (1000)
   entries, each expiring after `STABLE_SESSION_TTL_MS` (1h), with LRU eviction at the cap —
   bounded regardless of how many identities or pools exist.
   **What actually lifts the limit is the pool cooldown.** `classifyRateLimitScope` scopes this
   provider's 429s to `network`, `shouldCooldownPool` accepts that, and the attempt loop calls
   `flagPoolCooldown` for the (pool, provider) pair, so the selector stops handing out that spent
   exit.
   **The probe path cools its pool too.** `ProviderProbingService` dispatches outside `runAttemptLoop`,
   so it cannot inherit the attempt loop's cooldown; it calls `flagPoolCooldown` itself, gated on the
   same predicates live dispatch uses — `shouldCooldownPool(error) || isPoolConnectFailure(error)`.
   A probe that burns an address therefore retires that (pool, provider) pair instead of leaving it
   selectable for the next probe or client request, which is what let probe traffic spend a set of
   addresses while client traffic never saw a 429. The gate is deliberately no looser than the client
   path: a bad model id, empty content, a deadline, or a 400 says nothing about the egress and must
   not sideline a healthy pool. `recordProbeHealth` keeps owning account health separately — pools and
   accounts are different machines, and the account branch still runs for credentialed providers.
   **One probe, one completion, one verdict.** The console's Test button used to answer from the
   provider's published catalog for an egress-scoped provider, with a second "prove it generates"
   action behind it. That split was wrong on its own terms: a catalog listing is not evidence about
   generation, so the first click could only ever produce an intermediate state the console had to
   explain, and the operator had to ask twice for one answer. `probeModel` now always dispatches —
   `probeAllModels` likewise dials every model instead of reading the catalog once. The result
   carries `kind: "generated" | "refused"`; there is no `mode`, because there is no second question.
   `spendQuota` is gone from `ProbeModelRequest`, and the all-accounts route lost its refusal for it.
   **The dispatch runs the shared path, not a bespoke fetch.** `discovery/probe-dispatch.ts` calls
   `ProxyRequestPreparer.prepare` and then `acquireAttemptLeases` — the same admission lease, pool
   slot, sibling guard, and routing reservation live traffic takes — before handing the canonical
   request to the adapter. Measured 2026-10-25, a real dispatch of `opencodeft/mimo-v2.6-flash-free`
   answers `503 proxy_pool_unhealthy` with `details.reason: "candidate_pool_missing"` and origin
   `network` in ~1.7 s without leaving the box: the requesting tenant owns no pool, while the
   pool-owning tenant's pooled candidate is in the plan, so `acquirePoolSlot` fails closed rather
   than dialing direct from the host address. The probe reports that verbatim — `kind: "refused"`,
   `code`, `errorOrigin`, `reason` — and `allowanceSpent` is absent because nothing was charged. A
   refusal that reached the adapter (including a 429) carries `allowanceSpent: true`. One probe is
   one candidate: no candidate failover and no retry-after-backoff. The one retry is same-candidate
   egress failover, and it exists because the first attempt produced no answer: an egress-keyed 429
   is refused by *that address*, the next exit has its own untouched allowance, and re-leasing after
   `flagPoolCooldown` is what live traffic does. It is bounded by `MAX_EGRESS_FAILOVERS` from the
   attempt loop, never re-runs for an account-scoped 429, a 5xx, a transport error, or a candidate
   with a single exit, and `exitsTried` on the outcome reports how many exits the probe actually
   burned. Each exit attempt gets a freshly armed deadline and signal so a retry cannot inherit a
   consumed budget; the probe's own budget remains the outer bound.
   **The console renders two states, not three.** `dashboard/src/lib/probe-view.ts` maps the result
   to `generated` or `refused` and nothing else; the per-row Prove control, its cost label, and the
   `listed upstream` headline are gone with the state they described.
   > **Koreksi.** Two earlier readings in this doc were wrong and are retracted here. First, that
   > this was purely a per-address cap with the handle irrelevant: the handle sharing was real
   > (every caller collided on `opencode:default`) but it was not the cause of the observed 429s.
   > Second, that the shared handle made a spent allowance "follow the gateway across every exit":
   > that inverted the causality. Both exits were simply already spent — 16 pools had been burned,
   > and the probe path is what burned them. The per-address keying is the correct model; the
   > identity-scoped handle stands on its own merits and is not a quota mechanism.
   A row that generates stays in the catalog even when an address's allowance is spent, because a
   tenant alias or fallback combo may name it and `seedBundledModels` prunes any `builtin` row the
   catalog no longer declares — after which routing reports `model_not_found` for that alias. That
   is a reason to keep a live row, never a reason to keep a dead one: a row that cannot generate is
   a routing candidate that fails every dispatch, so it is removed and the alias is repaired.
   `DEFAULT_PROXY_BYPASS_PROVIDER_IDS` derives the one
   proxy-bypass default that console routing, provider detail, and domain registration all read.
   `PROVIDER_COMPATIBILITY_PROFILES` holds wire overrides for the three `opencode*` hosts and for
   `browseruse`, whose two dialects live under one origin. `PROVIDER_PROMOTIONS` carries
   time-boxed promotions (label, model ids, inclusive date window) that the provider console
   surfaces as a badge; an ended window disappears on its own. WorkBuddy's free
   `deepseek-v4.1-flash` window is the first entry — the provider serves that metadata only
   inside its authenticated product config, so the window is declared here rather than fetched.
2. **Capabilities** (`default-registry.ts: PROVIDER_CAPABILITIES`, keyed by every `BundledProviderId` with
   a `satisfies` check, so a missing key is a type error): `loadAdapter` (required) plus any of
   `loadModels`, `loadAuthentication`, `loadQuotaCollector`, `loadModelDiscovery`,
   `modelDiscoveryRequiresCredential`, `endpointPathsByWireFamily`, with `oauthCapability()` /
   `quotaCapability()` / `openAIModelDiscovery()` / `configuredProvider()` factories.
3. **Lazy import**: every `load*` is `async () => (await import("…")).export`, so nothing provider-specific
   evaluates at startup. `resolve()`, `resolveAuthentication()`, `resolveQuotaCollector()`, and
   `resolveModelDiscovery()` single-flight and cache on first use, keeping protobuf-heavy adapters
   (Cursor, Devin) out of the boot path.

**Capability split.** `loadAdapter → ProviderAdapter.dispatch()` takes a canonical request and emits
canonical events, via `createApiKeyAdapter(spec)` / `OpenAICompatibleAdapter` or a bespoke class.
`loadAuthentication → { client, refresher }` serves the console login routes;
`loadQuotaCollector → QuotaFetcher` serves the console quota routes and never dispatch health;
`loadModelDiscovery → ProviderModelDiscovery` (+ credential flag) is TTL-cached 10 min when credential-free,
always live when credential-scoped.

**Browser Use is one provider with two dialects.** `integrations/browseruse.ts` serves the OpenAI
chat wire on `/api/v4/llm/v1/chat/completions` and the Anthropic Messages wire on
`/api/v4/llm/anthropic/v1/messages` from `https://api.browser-use.com`, both authenticated with the
same bearer token — which is why it is one row rather than an OpenAI-compatible row plus an
Anthropic-compatible one. The Messages side gates on the Claude Code fingerprint, so
`buildExtraHeaders` stamps `buildCustomClaudeCliHeaders()` for that wire only; without it the
gateway answers with a synthetic run-exit stub instead of model output. The gateway also
mislabels response framing (a JSON answer keeps the SSE terminator), which the shared transport
handles — see `src/protocol/PROTOCOL.md`.

BYOK/custom providers bypass all of the above: `registerByokProviders()` / `syncByokProvider()` build an
`OpenAICompatibleAdapter` from the DB row's `base_url` + `compatibility_profile` and register it via
`registry.upsert()` — no restart, SSRF-validated hosts via `liveProviderUpstreamHosts()`.

**Derived wire contract** (`operations/byok-wire-profile.ts`). A custom row persists only a base URL, an
optional compatibility profile, and `wire_family_default`; the adapter's served families, per-family
endpoint paths, and credential header shape are *derived* from those so registration
(`provider-catalog-service.ts`) and the probe/model-sync fallback (`discovery/probing-service.ts`) cannot
drift. An explicit `endpoint_paths_by_wire_family` names exactly the served families; otherwise a `chat`
default serves the OpenAI pair (`chat` + `responses`) and a `messages` default serves `messages` only.
`embeddings` is opt-in only: a profile that declares it gets the bare-root `/v1/embeddings` path and the
generic adapter posts there, while a provider that does not declare it keeps rejecting that wire. The
credential header follows protocol truth, not a per-provider special case: a Messages-only upstream reads
`x-api-key`, anything that also serves an OpenAI wire reads `Authorization: Bearer`. `cli_identity`
(boolean, default true) controls whether the official CLI identity headers are stamped; the mutually
exclusive `gateway_user_agent` (boolean) instead stamps `user-agent: LianRouter/<version>` from
`operations/gateway-user-agent.ts`, which is how a provider opts out of CLI cloaking.
`POST /providers/connection-test` (ad-hoc, unsaved provider) reuses the same derivation to probe
`GET <base>/v1/models` with the matching auth header before anything is persisted.

**Xingchi adapter and model discovery.** The default registry registers a real Xingchi API-key adapter using the shared OpenAI-compatible adapter factory. Probe and runtime dispatch resolve that same registration, including legacy persisted provider rows with no `base_url`. Chat, Responses, and Messages use the official `api.xingchiapi.com` origin with `/v1` endpoint paths, so previously persisted `/v1/*` catalog paths remain dispatchable. The registered credential-scoped discovery capability reads `/v1/models` through the injected validated outbound fetch, maps Claude ids to Messages, and retains the existing per-account catalogs/union behavior. No synthetic model catalog is registered. Explicit BYOK rows still use the normal registration/update path; authorization, selected-account credentials, network pools, and SSRF validation remain unchanged.

**Probe account refusals.** A model probe may try one additional eligible account after an upstream HTTP 400 `invalid_request` without a structured provider code, credential/client-policy evidence, rate-limit scope, or retry delay. This exception never widens account selection or changes normal classified retries. Two opaque refusals stop the exception; an unsuccessful fallback retains the first refusal and its captured exchange. `accountAttempt` reports the one-based answering attempt, or total accounts tried on refusal.

**Streaming probe recovery.** After an opaque upstream 400, a non-stream Responses probe retries once per account over the same wire with streaming and at most 32 output tokens, before account fallback. Other refusal classes do not trigger this retry. `streamedRetry` reports whether this path was attempted.

**Xingchi Astra metadata and transport.** Only the exact Xingchi model IDs `gpt-6-astra` and `gpt-6.3-astra` use the Astra baseline when the vendor returns an ID without details: 1,050,000 context tokens, 128,000 output tokens, text and image input, text output, reasoning, function calling and Responses web search. Explicit vendor limits, input modalities and capability restrictions take precedence. This fallback does not apply to similarly named variants or other providers. Re-sync persisted Xingchi models after activating the updated backend; a restart alone does not reconcile discovered metadata.

For these two models, the bundled adapter sends Chat and Responses requests upstream as streaming `/v1/responses` requests without `stream_options`. The caller still receives its requested JSON or SSE format. Messages targets and adapters without Responses support retain their original wire behavior. Declared capabilities do not establish live upstream availability.

## Seeding / catalog / discovery flow

1. **Static source of truth**: per-provider `*_MODELS` arrays built with `defineModel`, with limits/cost
   fallback into `discovery/models-dev-catalog.ts` (offline `base-models.json` snapshot, no runtime
   network) — except a row marked `free: true`, which always takes `FREE_TIER_COST` (zero input/output) so a
   free-tier entry is never priced by the model it wraps; loaded lazily via `loadModels` and memoized
   per-process by `operations/model-catalog-cache.ts`.
   The catalog fallback covers **limits and pricing only**, and now resolves them per provider: an exact
   `provider:model` row always wins, and the bare-id fallback answers only when every row for that id agrees
   — `undefined` otherwise, so a row keeps its own declared limits instead of inheriting another reseller's
   (hundreds of bare keys disagree about limits/pricing across resellers). Capability is declared by
   the row and never inherited. A capability a row does not name is left to the routing ladder rather than
   guessed — `buildCapabilityProfile` treats the
   codec wires as able to carry image/document/audio parts, and an upstream that cannot accept one degrades
   it itself. Reasoning and tools are never stripped: `buildCapabilityProfile` grants both regardless of the
   row's recorded flags or its `source`. A `false` there — a discovered row with no metadata, or a catalog row
   set explicitly — must not silently rewrite a request the caller asked for. The upstream decides whether it
   can serve them and returns its own error if it cannot.
2. **DB materialization**: `seedBundledProviders()` upserts `providers` rows; `bundledModelCatalog(registry)`
   aggregates `modelsByProvider` (conflicting endpoint paths for one wire family throw); `seedBundledModels()`
   reconciles `models` rows keyed `(provider, model, endpoint)` — deletes drifted builtin pairs, upserts with
   capability/cost reconciliation, never touches operator `enabled`.
3. **Live discovery**: credential-free providers are TTL-cached, credential-scoped discovery is always live.
   Generic path is `fetchOpenAICompatibleModels()`; one-shot connectivity probes go through
   `discovery/probing-service.ts`, sharing the catalog contract with console routes. Discovery also
   records what a model *generates*: an entry's `kind` (`image`/`video`, as served by generation
   backends) or an OpenRouter-style `output_modalities` array lands in `modalities.output`, which the
   console generation catalog reads. Without it every discovered model claimed text output, so a
   text-to-image model was indistinguishable from a chat model.

## Authentication: the OAuth kit

Provider-agnostic kit every per-provider login client builds on: the `OAuthLoginClient` contract, PKCE
helpers, device-flow correlation, token-endpoint request lifecycle, local JWT inspection, cross-process
refresh orchestration. Provider specifics (authorize URLs, client IDs, token field names, JWKS manifests)
stay in `integrations/<name>/*-oauth.ts`.

- **One login contract.** `OAuthLoginClient` declares device-code and browser-code support plus
  authorize/exchange/start/poll methods; each client implements only the flows its upstream offers.
- **Base class and lifecycle.** `oauth-client.ts` encapsulates PKCE authorize-URL building, form token
  exchange, normalized token parsing, and refresh, with protected hooks for scopes, extras, and field
  mapping; its `FetchLike` seam keeps tests off the network. `oauth-device-flow.ts` owns the generic device
  start/poll lifecycle; `oauth-flow-store.ts` owns token-endpoint POST helpers, deadline-composed signals, and
  the Redis-backed `OAuthFlowStore` (900s TTL) holding pending browser flows, device correlation, and
  `providerState` — which the console routes persist, so an in-flight login is shared across instances.
  Response parsing stays with the caller, where provider field names live.
- **JWT as defense-in-depth.** `jwt-validator.ts` treats TLS-to-the-issuer as the primary trust boundary:
  opaque tokens pass through untouched, JWTs always get structural and registered-claim checks, and
  signature verification only when the manifest declares `providerJwtVerification` (JWKS). Only asymmetric
  algorithms verify; `none` and `HS*` are rejected against downgrade.
- **Coordinated refresh.** `oauth-refresh-service.ts` layers an in-process single-flight map over a Postgres
  lease (`lease_owner` / `lease_expires_at`) acquired by conditional `UPDATE`; `persistRefreshed` /
  `disableAccount` are lease-fenced, so a loser whose lease expired writes zero rows instead of clobbering
  its peer. `loadAccountWithFreshness` supplies the skew-adjusted `dueAt` (`OAUTH_REFRESH_SKEW_MS`, 5 minutes).
- **Typed refresh failures.** `DEFINITIVE_PATTERN`
  (`invalid_grant|invalid_token|unauthorized_client|revoked|refresh_token.*expired`) marks permanently dead
  credentials; a bare 401 with no body match is still definitive, while timeouts, 5xx, 429, and
  `temporarily unavailable` stay transient and safe to retry.

Rules: no provider host, client secret, or token field name lives here. `providerState` is server-side only
and never echoed to the dashboard. Opaque tokens are never locally "validated"; the issuer validates them on
next use. Refresh never races: same-process callers share one promise, cross-process peers fence on the lease
owner id. Token helpers must not leak `Bearer` material into logs or errors.

## Quota: one shape, one window engine

Shared kit: one result shape, one dispatch entry point, one declarative window parser, one connectivity probe
for key-only providers. Provider specifics (endpoint URLs, field names, plan derivation) live in
`integrations/<name>/*-quota.ts` and the registry's `loadQuotaCollector`.

- **One result shape.** `ProviderQuotaResult` carries `source`, `plan`, `windows` (each a
  `ProviderQuotaWindow`: `kind`/`label`, used/remaining percents, `resetsAt`, optional absolute
  `used`/`limit` and `recurring`), and `error`. Every collector returns it, so console surfaces never branch on
  provider identity. The shared guards coerce unknown upstream JSON without throwing (`isoDate` accepts epoch
  seconds/millis and date strings), and `cleanError` redacts `Bearer` material and caps messages at 240 chars.
- **Dispatch through the registry.** `fetchProviderQuota` lowercases the caller id, canonicalizes it with
  `resolveProviderId`, and resolves the handler via `registry.resolveQuotaCollector()`; a provider with no
  collector gets `unsupportedQuota(providerId)`. `QuotaFetcher` is the
  `(credential, fetcher) => Promise<ProviderQuotaResult>` type the registry supplies.
- **Declarative window engine.** `parseQuotaWindows` maps a response tree to windows from
  `QuotaWindowMapping` rows: priority-ordered value paths for used/remaining percent, reset, and absolute
  used/limit, plus `valueMultiplier` (e.g. 100 for 0–1 ratios), `derivePercent`, `emitWithoutPercent` for
  countdown-only windows, and plan overrides. Only simple percentage-tree responses use it — Tencent billing
  envelopes, WorkOS usage arrays, and duration-derived labels keep bespoke parsers.
- **Key-only connectivity probe.** `probeApiKeyConnectivity` hits the provider's `/models` (via
  `providerBaseUrl`) with the key: 401/403 means definitively invalid-or-revoked, 2xx means valid, anything
  else is an inconclusive transport/wire error surfaced as-is, never a credential verdict. It throws on
  transport failure and returns a `ProviderQuotaResult` otherwise. It sends no probe-specific User-Agent.
- **Cline's collector routes by credential kind.** `api_key` credentials (wrapped by
  `markClineApiKeyCredential`) go to that `/models` probe, while OAuth credentials keep the
  `users/me` quota surface — keys carry no OAuth envelope and upstream exposes no quota
  endpoint for them, so a 401 from `users/me` would be meaningless.

Rules: `FetchLike` is the transport seam — collectors take an injected fetcher so tests never touch the
network; quota fetches time out at 15s. Collection is read-only and best-effort: failures land in
`result.error`, never as thrown dispatch errors. Absolute `used`/`limit` are optional enrichment; percents
plus `resetsAt` are the contract the dashboard renders. `codexJwtAccountId` is the one sanctioned JWT peek
here — quota attribution, not authentication.

## Discovery: what models exist, and do they work

Owns the credential-scoped discovery contract, the tolerant OpenAI-compatible `/models` fetcher, the offline
models.dev billing catalog, and the probing/orchestration service that syncs discovered models into the
database. Per-provider entry points live in `integrations/`, registered as each `loadModelDiscovery`.

- **Non-OpenAI rosters.** `discovery/bespoke-model-discovery.ts` reads a model list and pins every id to a
  named wire family and endpoint; `discovery/provider-model-lists.ts` supplies the per-provider request
  (URL, auth header, wire). A provider whose roster is not a flat chat list — Kimi and the four MiniMax
  plans on Messages, Muse and Codex on Responses, Copilot's policy-filtered catalog, ClinePass's
  `cline-pass/` bucket, MiniMax's nested agent envelope — goes through there rather than through
  `fetchOpenAICompatibleModels`, because the generic fetcher would register those ids on
  `/v1/chat/completions` rows the adapter rejects with `capability_unsupported`. `test/providers/discovery/
  discovery-request-contract.test.ts` pins the URL and auth header of every wired provider's request, so a
  wrong header cannot pass as "wired".
- **Discovery replacement policy.** A provider declares `modelDiscoveryMode` as `merge` (default) or
  `replace`. Merge retains the existing additive `/models` contract. Replace mode accepts only a
  nonempty live roster, upserts its metadata and removes absent builtin/discovered `(model, endpoint)`
  rows for that provider in one transaction; manual rows are operator-owned and preserved. Startup
  seeding skips a replacement provider once any discovered rows exist, so a fetched snapshot survives
  restart while a first-run install still receives its bundled fallback.
  Antigravity uses replacement because its static roster is only a fallback; account `fetchAvailableModels`
  is authoritative. Failed/empty discovery does not mutate rows.
- **Freepi.** The first-run fallback is `deepseek-v4.1-flash` only. A successful, nonempty
  credential-scoped `/v1/models` list replaces automatic routes; the public catalog groups never seed
  routes. The official inference origin and its `/v1` base both discover at `/v1/models`. Dispatch
  uses the bare origin with `/v1/chat/completions`, `/v1/responses` or `/v1/messages`. The exact
  [sponsored model](https://freepi.ai/models/deepseek-v4.1-flash.md) has zero token cost; explicit
  vendor limits and capability restrictions override the published defaults. Migration `0039` promotes
  an official `freepi` BYOK parent in place, rejecting ambiguous origins or inherited tenant scope.
- **Antigravity request-shaped refusals.** Cloud Code answers a request it refuses on
  content with a bare `RESOURCE_EXHAUSTED` 429 — no reset time, no retry hint, no
  details — while the account still has allowance. The adapter distinguishes that
  shape from a documented quota reset (`antigravity.ts:isBareAntigravityExhaustion`)
  and retries once with the system text preserved verbatim but moved to the front of
  the first user turn (`moveAntigravitySystemInstruction`). A second refusal becomes a
  request-scoped `invalid_request`, so account health is not penalised for a verdict
  about one payload. The hosted `googleSearch` tool is attached only for a tool
  declared as the native `web_search` type: matching by name made a client's own
  `web_search` function collide with it, which upstream rejects with
  `tool_config.include_server_side_tool_invocations`.
  The compatibility retry applies independently on production and sandbox responses.
  Mixed native search and client functions enable server-side tool invocations;
  Google `RetryInfo.retryDelay` is preserved as cooldown evidence instead of using
  the generic rate-limit or capacity fallback.
- **Tolerant `/models` parsing.** `fetchOpenAICompatibleModels` accepts `data|models|items` envelopes and
  assorted pricing/context field names, detects chat-vs-responses wire families per entry, sanitizes unknown
  ids via `sanitizeUpstreamLabel`, and falls back to the offline billing catalog: `modelsDevCatalog` loads
  `base-models.json` once and exposes `resolve(providerId, modelId)` — exact `provider:model` under the id's
  models.dev filing name (see below), then an unambiguous bare id, then its date-stripped form, `undefined`
  when none match or the bare id is ambiguous — for context/output metadata plus `costFor()` — enrichment
  with no network round-trip. Precedence at the call site is upstream first, then this catalog, then the
  floors: `parsedContext ?? fallback?.contextLimit ?? 200_000` (and `64_192` for output), so a provider that
  states its own limits is never overridden by the catalog. models.dev is authoritative mainly for **pricing**
  — an upstream `/models` response rarely states a price — and its limits are a secondary source.
  `resolve()` is fail-closed and provider-specific (right for metadata), while `costFor()` additionally
  falls back to the rate the catalog records for the model itself: a reseller that republishes a model
  without publishing its own rate is billed the model's global rate, never `$0.00`. Discovery callers pass
  their `providerId` so limits and pricing come from the row for
  the provider actually serving the model. Non-OK responses
  return `null`; the request carries a 10s timeout composed with the caller's signal.
- **Provider id → models.dev filing name.** A LianRouter provider id is not always the key models.dev uses:
  `opencodeft` serves `opencode.ai`, whose rows models.dev files under `opencode`. `MODELS_DEV_PROVIDER_IDS`
  in `models-dev-catalog.ts` maps those ids, and `resolve` tries the id as given first, then the mapped name —
  a second chance, never an override, so a provider the catalog already carries under its own id still wins.
  The mapping covers only ids backed by the deployment's own upstream; a match resting on model ids alone is
  deliberately absent, because the same generic id appears under hundreds of resellers and a guess would
  attribute a stranger's limits to this gateway's serving — the failure the bare-id disagreement rule exists
  to prevent. A provider with no models.dev counterpart (a private gateway, a BYOK endpoint) stays unmapped
  and keeps its declared limits.
- **Refreshing the snapshot.** `bun run scripts/ci-generate-models-dev-snapshot.ts` re-downloads
  `https://models.dev/api.json` and rewrites `base-models.json` (minified, one row per `provider:model`,
  pruned to the fields the resolver reads). Run it by hand when the catalog goes stale; the server never
  fetches models.dev at runtime.
- **Probing orchestration.** `ProviderProbingService` separates network probes from the Drizzle catalog
  repository while sharing the provider catalog contract: `probeModel` runs a one-shot connectivity test
  (latency + TTFB + sample or typed error, honoring an optional `route`/`wireFamily` override),
  `probeAllModels` batches at `PROBE_CONCURRENCY = 5` after a sequential warm-up, and `syncModels`
  reconciles into the `models` table. Every attempt resolves its credential via `resolveCredentialForAccount`,
  classifies failure with `classifyUpstreamFailure`, and reports health through `recordAccountFailure` /
  `recordAccountSuccess`. The phases `probeModel` orchestrates — target/endpoint resolution, account
  selection, adapter resolution, preference loading, request construction, health recording, verdict
  computation, and sample extraction — live in `discovery/probe-phases.ts` as plain functions taking a small
  args object, so the method body reads as named steps. The dispatch-and-retry step stays inline: it owns
  the event stream, TTFB, captured request, and pool binding across the retry, and its `release` must run on
  the same frame as the binding. A refused CONNECT (`ProxyConnectError`) retries the *same* account on a
  fresh exit (up to `MAX_PROBE_EGRESS_FAILOVERS` = 2 extra tries) and reports the failed pair through the
  injected `coolPool` port, which the console wires to `flagPoolCooldown`. Burning one account attempt per
  bad exit misreported a proxy fault as an account fault and exhausted the attempt budget before reaching a
  working exit. A probe's pre-stream budget is `LIANROUTER_UPSTREAM_TIMEOUT_MS` — the same
  contract live dispatch enforces — and the streamed retry re-arms both the signal and the deadline, because
  a budget already consumed by the first attempt cannot also cover the retry. A tighter fixed budget reports
  a healthy reasoning model as `transport_closed` and the operator reads "request was cancelled" for a
  provider that was only thinking. Probe dispatch carries `LIANROUTER_PROBE_MARKER` in
  `ProviderDispatchContext` and telemetry; `createProbeFetch` strips any
  `User-Agent` before the validated fetch.
- **Wire reconciliation.** `applyDiscoveredWire` merges a discovered wire family/endpoint onto a registered
  model for probing without mutating the catalog; `staticEndpointForWire` maps a wire family to the
  provider's own bundled-catalog path and backs explicit-wire probes plus manual registration. Probing takes
  its outbound fetch from `ProbeOutboundResolver`, which may return a pool-bound binding carrying fetch +
  `networkPoolId` + `release`. The result keeps that identity: `networkPoolId` names the pool that served the
  attempt and `poolHost` its `host:port`, both absent on a direct dial. `poolHost` comes from the
  `network_pools` row via `loadPoolEgressHost`, which reads only `endpoint_config` and never the decrypted
  credential, so the console can show which exit answered a free-tier 429 without ever holding the secret.

Rules: discovery never imports console presentation types — probe contracts live here so the lower layer
stays console-free. Failures yield `null` or a `ProbeModelResult` with `ok: false`, never a thrown dispatch
error. A failed probe carries the status it stands for (`httpStatus`, plus `code`) rather than a fixed one:
`computeProbeVerdict` passes a `GatewayError`'s own status and code through, so an upstream 429 is recorded
and answered as 429, and only an unclassified throw (`unknown_error`, no `GatewayError`) becomes 500. The
console records that status in `telemetry_events.http_status`; without it the Usage projection fills a
`failed` row with 500 and an exhausted free tier reads as a gateway fault. Credential-free discovery may be
cached (see Operations); credential-scoped discovery is never cached
here, because entitlements must reflect the caller's account. Upstream arrays and numbers pass through
bounded-array and bounded-number guards so a hostile `/models` payload cannot blow up memory. A wire family
is never taken from the discovery payload alone: the generic `/models` fetcher carries no wire information
and guesses from the model id, so `applyDiscoveredWire` admits a guess only when the provider's own contract
(`supportedWireFamilies`, from the registry or the BYOK profile) contains it. Without that gate a
Messages-only custom provider was discovered onto `chat` rows its adapter rejects at dispatch with
`capability_unsupported`, and a chat-only OpenAI-compatible provider inherited the `responses` guess for
`gpt-5`/`o3`-style ids. A corrected wire family moves a model to a new `(model, endpoint)` row, so a sync
also prunes that provider's superseded `discovered` rows for the ids it resolved.

## Per-provider system prompt

`provider_routing_settings.system_prompt` is optional text prepended to every request routed to that
provider, as a canonical `system` part. Empty/NULL injects nothing, which is the default for every row.

- **Why per provider, not global.** The reason to add one is a property of the upstream — it wants a
  nudge, a format reminder, or a routing hint — and one global prompt would corrupt every model that
  did not expect it. `route-catalog.ts` resolves the prompt for the candidate's tenant into
  `RouteCandidate.system_prompt`, so only providers with a configured prompt carry the field at all.
- **Why the routing table, not `providers`.** A built-in provider's `providers` row is seeded and owned
  by the build, and the console refuses to write it (`provider_is_builtin`). The setting belongs where
  the operator can actually reach it: beside `bypass_proxy` and `max_inflight`, on the row that already
  holds the per-provider operator settings.
- **Tenant override is per field.** A tenant row wins for the fields it sets, and an unset prompt falls
  through to the global (`tenant_id IS NULL`) row — not the whole-row precedence
  `resolveTenantOverride` applies to the other routing settings. A tenant that changed only its strategy
  must keep inheriting the global prompt rather than blank it. `console/providers/detail/store.ts`
  reports the same chain, so the card and dispatch cannot disagree.
- **Why it lives on the candidate.** Failover moves an attempt to a different provider, and each
  provider's text is its own: an attempt that falls back must carry the text of the provider it
  actually reaches, not the one it started on. `dispatch/proxy-request.ts` merges it per attempt,
  before either the streaming or the buffered path reads `dispatchRequest`.
- **Why `system` and not `instructions`.** All four wire encoders emit `system`; `instructions` is
  Responses-only, so a hint written once would vanish on a chat or messages route.
- **Order.** The provider text is prepended, the client's own system content follows it. Neither
  overwrites the other.
- **Ceiling.** `MAX_PROVIDER_SYSTEM_PROMPT` (8 000 chars) is enforced by `normalizeSystemPrompt`,
  which also maps empty/whitespace to NULL so a blank string cannot become an empty system message on
  every request.

## Media ids are not registered

Some upstream catalogs list image and video generation models alongside their chat models. Those ids
are deliberately absent from the bundled catalogs because the gateway has no image or video wire
family — `WireFamily` is `chat | responses | messages | embeddings | native`, and `native` is a
per-provider codec (Cursor, Devin), not a generic media escape hatch. Registering one of these ids as a
`chat` row would advertise a capability dispatch cannot serve.

Known ids in this position, recorded so the omission reads as a decision rather than an oversight:

- `xai` — `grok-2-image-1212`, `grok-imagine-video`.
- `venice` — `venice-sd35`, `flux-2-pro`, `gpt-image-2`.

Their providers' text and embedding models are registered normally. Adding these would mean introducing
an image/video wire and its request/response codec first.

## Operations: runtime glue

Runtime glue between the static registry and the database: seeding, layered caches, client-version
resolution, account health, credential decryption, CLI identity headers, session affinity, upstream
deadlines. Routing, console, and discovery consume providers through these services — never by importing
`integrations/` or hardcoding hosts, versions, or health thresholds.

- **Catalog materialization.** `seedBundledProviders` inserts shipped provider rows but never prunes them, because deleting a provider cascades its accounts, models, and routing settings. `seedBundledModels` reconciles compiled fallback rows by `(model, endpoint)`. A provider using `modelDiscoveryMode: "replace"` retains its discovered snapshot and operator-added manual rows across restarts; before the first successful fetch, its bundled fallback is seeded. `registerByokProviders` / `syncByokProvider` wire tenant-supplied endpoints with SSRF validation.
- **Three cache layers.** `getCachedModels` caches the loader *promise* per provider for the process lifetime
  (LRU-bounded, failures evicted so they retry). `getCachedModelDiscovery` caches only credential-free
  discovery (e.g. Cline's public roster) for 10 minutes. `getCachedVersion` caches version strings in a TTL
  cache (5-minute default; the resolver's own is 30 minutes) with backoff retry and single-flight dedupe.
- **Client-version resolution.** `createClientVersionResolver({ key, fallback, sources, minVersion? })`
  returns a sync `get()` plus async `ensure()` / fire-and-forget `refresh()` and test-only `reset()`.
  Resolution order is discovered → pinned fallback, so a stale version always beats blocking dispatch; there
  is no environment override. Sources default to npm-style `version` / `dist-tags.latest` JSON, covering npm,
  PyPI, and plain-text release pointers; WorkBuddy desktop additionally reads the official
  `https://www.workbuddy.ai/v2/update?platform=workbuddy-win32-x64-user` manifest because its
  four-segment desktop build version is not standard semver. `minVersion` discards any discovered version below it —
  trap: npm's `cline` package is the 3.x CLI while Cline's API gates on the 4.x extension version, so probing
  npm first "upgraded" Cline 4.1.18 → 3.0.62 and the API rejected every request with "please make sure you're
  using the latest version". Discovery must move a client forward, never backward.
- **Account health machine.** `classifyAccountError` maps failures to `AccountErrorCategory` (`quota_exhausted` /
  `rate_limit_transient` / `model_capacity` / `auth_invalidated` / `policy_blocked` / `server_error` / `timeout` /
  `unknown`), an
  origin (`gateway`/`upstream`/`network`), and a scope (`account`/`provider`/`model`/`pool`/`tenant`/`request`/
  `network`/`unknown`). `recordAccountFailure` applies per-category fallback cooldowns, each read from
  `src/config.ts` (`LIANROUTER_ACCOUNT_RATE_LIMIT_COOLDOWN_MS` 15m, `LIANROUTER_ACCOUNT_QUOTA_COOLDOWN_MS` 1h,
  `LIANROUTER_ACCOUNT_MODEL_CAPACITY_COOLDOWN_MS` 2m, `LIANROUTER_ACCOUNT_TRANSIENT_COOLDOWN_MS` 30s,
  `LIANROUTER_ACCOUNT_UNCLASSIFIED_COOLDOWN_MS` 1m) so an operator can retune the machine without a code change.
  An upstream `Retry-After`/`x-ratelimit-reset` header or a duration quoted in the provider message always wins
  over the fallback. xAI Grok Build is the one pinned provider rule: its free-tier exhaustion
  (`subscription:free-usage-exhausted`, "included free usage", "rolling 24-hour window") is a 24h
  `quota_exhausted` cooldown — never the generic 1h fallback and never `degraded`, so the account cannot re-enter
  rotation inside the provider's own reset window. Every non-`active` classification except `disabled`
  carries a `retryAt`, because `sweepExpiredCooldowns` selects on `cooldownUntil IS NOT NULL`: a `degraded`
  row with a null deadline would never be swept back and would stay unroutable until an operator restored it
  by hand. `disabled` is deliberately permanent — a rejected credential with no OAuth-refresh recovery path
  is not swept, so it carries a null deadline. Only real credential evidence disables: deterministic
  content-policy rejections (`11140` and its safety-review phrasing) and hosted-tool failures
  (`web_search`/`x_search`/`web_fetch`) are excluded, because refreshing the token cannot change them.
  The buddy family (`cb`/`cbcn`/`workbuddy`, declared once as `BUDDY_PROVIDER_IDS` in
  `provider-metadata.ts`) is the one family whose `11140` the classifier splits, because that code
  carries two opposite verdicts and the body is the only thing that separates them. A body naming a
  restriction on the account ("Your account has been restricted due to unusual activity", with an
  appeal action) is a ban: the credential is refused, not throttled, so it becomes
  `policy_blocked_banned` and disables immediately with no deadline. A cooldown was the old bug —
  the row stayed in the plan for the whole window, so a client's retry budget burned healthy sibling
  accounts. A body that only refuses the request (a safety review, or `11128` channel verification)
  becomes `policy_blocked_invalid_request` and mutates nothing: the credential is fine and the fault
  is the request shape. A refused proxy CONNECT is likewise never an account fault — the tunnel never
  opened, so no upstream saw the request — and is scoped to the pool with no account penalty: dispatch
  and the probe both cool the `(pool, provider)` pair and retry the same target on another exit.
  A 402 is quota-shaped and cools down rather than disabling, and a 407 is `network`-origin so it can never
  mutate an upstream account.
  `reportAttemptOutcome` is the per-attempt hook, `recoverAccount` / `sweepExpiredCooldowns` run recovery, and
  every transition is journaled to `healthEvents`. A throttle (`rate_limit_transient` / `model_capacity`) with
  a `modelId` cools the **(account, model)** pair through `modelCooldowns` instead of the account, so the
  account stays routable for every other model; the console reports those live backoffs beside the status.
  Recovery (`recoverAccount`, a consumed rate-limit reset) clears **every** routing exclusion — account status,
  `cooldownUntil`, and the per-model `modelCooldowns` map — because the routing catalog reads each of them
  independently: a recovery that left a per-model entry behind kept the account blocked for that model over the
  public API while the account read `active` and a direct probe (which addresses the account by id, bypassing
  routing eligibility) succeeded. A periodic quota check writes the error fields only while the account is
  `active`: for a parked account those fields are the health machine's reason, and a failing quota endpoint
  reported a whole provider as "Invalid or expired credentials", overwriting the `auth_invalidated` reason a
  dispatch 401 had just recorded.
  The periodic quota sweep (`listOAuthQuotaRefreshTargets`) skips accounts already marked
  `auth_invalidated`: a rejected credential does not repair itself, so every sweep is a guaranteed 401 that
  only re-confirms the row — the operator needs a re-login, and the console labels the account
  "Re-login required" rather than a bare `disabled`. Every other account is swept, `disabled` included, because
  a disabled row is not necessarily a revoked one and skipping it would let a credential die silently while the
  row still reads healthy. Clearing the mark is what returns an account to the sweep: replacing the credential
  or re-enabling the account (`updateAccount`) resets the same failure state `recoverAccount` does, so a
  re-authed account is probed again instead of sitting out of rotation forever.
- **Per-account request concurrency and usage.** `provider_accounts.max_inflight`
  (validated from 1 through 10,000) overrides the effective tenant/global
  `provider_routing_settings.max_inflight` for that account. `null` inherits the
  provider-routing value; when that value is also `null`, admission is unlimited.
  The route snapshot carries the resolved ceiling into the account-specific
  reservation bucket. Account responses report UTC-today usage from retained
  request telemetry and lifetime usage from `telemetry_usage_totals`.
- **Credential resolution.** `loadAccountWithFreshness` loads the account row plus its optional
  `provider_oauth_states` row in one query and computes `dueAt` as expiry minus skew (`OAUTH_REFRESH_SKEW_MS`,
  5m). `resolveCredentialForAccount` decrypts the stored ciphertext into a dispatchable `ResolvedCredential`
  (triggering the refresh service when due); `resolveAccountSecretString` is the string-typed read beside it.
- **Dispatch-time request context.** `resolveCustomCliHeaders` stamps Codex-CLI identity
  (`codex_cli_rs/<version>`) on chat/responses traffic and Claude-CLI identity (`x-app: cli` + stainless
  headers) on messages traffic so upstream sees realistic first-party tooling.
  `ProviderDispatchContext.network_pool_id` names the pool the attempt's egress actually uses (absent when
  it dials direct) — one pool row is one proxy endpoint, so this identifies the source address upstream
  sees. It is set by both proxy-request dispatch paths and by the probe path, and it exists because a
  per-client upstream handle must be bound to the egress that presents it; nothing else may key on it.
  Probe dispatch carries the internal `LianRouter-Probe` marker in context and
  telemetry; `createProbeFetch` strips any `User-Agent` before the network
  boundary.
  `resolveInboundSessionId` extracts affinity from session headers in declaration order (`x-conversation-id`, `x-session-id`,
  `x-session-affinity`, `x-opencode-session`, `x-claude-code-session-id`, `prompt_cache_key`,
  `prompt-cache-key`, `session-id`) or the canonical conversation id; `resolvePromptCacheKey` prefers an explicit caller cache key from any surface
  (chat `prompt_cache_key`, responses `prompt_cache_key`, messages `metadata.user_id`) before that
  session fallback, and never includes the client IP. `withUpstreamDeadline` binds the dispatch `deadline` to an abort signal with a releasable lifecycle so
  timers never leak. Its `abortFailure` classifier separates the two aborts that reach an adapter: a client
  disconnect is `transport_closed` 499, while the gateway's own expired pre-stream budget is
  `deadline_exceeded` 504. Mapping both to 499 blamed the caller for a slow upstream and made a provider
  timeout look like a cancellation. The deadline bounds **TTFB
  only**: a streaming adapter must call `lifecycle.release()` as soon as response headers arrive, because
  from there the gateway's stall/first-chunk watchdog owns the body. Leaving the timer armed silently
  truncates slow streams — `decodeSseEvents` cancels its reader on abort, the read resolves as *done*, and
  the decoder then synthesizes a `complete` terminal for a body it never finished reading.

Rules: only successful, non-empty values are ever cached — every failure path retries instead of pinning a
miss. `liveProviderUpstreamHosts` is the single source of upstream origins for SSRF binding; no second host map. Health cooldowns are parser-driven with short deliberate fallbacks; unknown
quota cadence parks an account for 1h, not 24h, and self-corrects on re-probe. Credential ciphertext is
decrypted only inside this layer (plus the refresh service); adapters receive plaintext via
`ResolvedCredential`.

## Integrations: one adapter per provider

The only layer that knows a provider's wire envelope, auth headers, OAuth endpoints, quota shapes, and
CLI-version quirks. The registry consumes these modules lazily — every `loadAdapter`, `loadQuotaCollector`,
and `loadModelDiscovery` is a dynamic import — so nothing here may run at startup time. Pure helpers
(`connect.ts`, `buddy-*-shared.ts`) are the exception: no provider identity, imported freely.
(`reasoning.ts` is likewise pure but sits one level up in `src/providers/`.)

**Generic `ApiKeyProviderSpec` rows** (preferred for OpenAI-compatible, bearer-auth hosts) declare data only:
`provider_id`, `endpoint_paths_by_wire_family`, `supported_wire_families`, `extra_headers` /
`buildExtraHeaders`, `prePayload`, `prepareRequest`, `credential_forwarding`, `promptCache`,
`gatewayUserAgent`.
`createApiKeyAdapter(spec)` builds the `OpenAICompatibleAdapter`, and `base_url` defaults to
`providerBaseUrl(provider_id)` so the origin has exactly one declaration. `GENERIC_API_KEY_SPECS` (in
`integrations/configured-openai-providers.ts`) covers seven
zero-hook hosts (`groq`, `mistral`, `siliconflow`, `fireworks`, `nvidia`, `gmi`, `ollamacloud`); other
single-file specs add hooks only where needed. `zai/spec.ts` shows the credential-codec variant
(`extractAccessTokenOrRaw` + `credential_forwarding: "never"`).

`integrations/meta.ts` is the spec-only sibling of `muse/`: Meta's Model API is the same `api.meta.ai/v1`
Responses surface and the same `muse-spark-*` catalog, reached with an operator API key from the Meta
developer dashboard instead of the subscription-minted key the Muse device login exchanges for. It therefore
declares no `base_url` (the metadata row owns the origin), imports `MUSE_CODE_MODELS` rather than restating
the roster, and has no `loadAuthentication` — the default key-only credential path plus
`probeApiKeyConnectivity` is the account test.

**Reseller and regional batches.** Most of the catalog is resellers and regional gateways whose whole contract is
an origin, a wire family, and a model list: `integrations/alibaba.ts` holds the four Alibaba key products
(`alicode`, `alicode-intl`, `alims-intl`, `alitp-intl`), because they are the same OpenAI wire on four hosts
and a key issued for one is rejected by the others — a selectable region would hide that. `deepseek.ts`,
`xai.ts`, `cohere.ts`, `together.ts`, `hyperbolic.ts`, `featherless.ts`, `nebius.ts`, `morph.ts`,
`tokenrouter.ts`, `venice.ts`, `bazaarlink.ts`, `llm7.ts`, `baidu.ts`, `tencent.ts`, `volcengine-ark.ts`,
`glm-cn.ts`, `byteplus.ts`, `dahl.ts`, `atria.ts`, `agnes.ts`, `api-airforce.ts`, `kilo-gateway.ts`,
`blackbox.ts`, `poolside.ts`, `vercel-ai-gateway.ts` and `chutes.ts` follow the same shape.
`integrations/minimax.ts` holds the four MiniMax plans: the two coding plans serve Anthropic Messages at
`/v1/messages?beta=true` behind `x-api-key`, and the two agent gateways (`minimax-code`, `minimax-code-global`)
serve Messages behind a bearer token plus a placeholder `x-api-key` and the agent identity headers.
`integrations/perplexity-agent.ts` is Responses-only. Two providers ship no static catalog because their
upstream publishes the roster only through `/models` (`chutes`, `vercel-ai-gateway`); they register an empty
catalog and rely on `loadModelDiscovery`, so Sync fills them.

**The Gemini wire family has three hosts.** `gemini.ts` posts to `generativelanguage.googleapis.com` with
`x-goog-api-key` and a per-model `:generateContent` path. `vertex.ts` reuses that module's
`buildGeminiPayload` and response decoders unchanged and changes exactly two things: the project-scoped path
(`/v1/projects/{project}/locations/{location}/publishers/google/models/{model}:generateContent`) and the
credential chain — a service-account JSON is signed into an RS256 JWT assertion and exchanged at Google's
token endpoint for a Bearer token (cached per credential, since an assertion lives an hour), an
`authorized_user` ADC JSON refreshes through the same endpoint, and a bare API key rides `?key=` on the
projectless path. `gemini-cli.ts` is a separate adapter because Cloud Code Assist has neither: the model
travels inside a `{project, model, request}` envelope POSTed to the fixed
`v1internal:{generate,streamGenerate}Content` RPC, so the URL carries no model and the auth is an OAuth
Bearer token.

**Vertex's `veo-*` ids are not registered.** They are video generation — `predictLongRunning` plus
`fetchPredictOperation`, a long-running-operation protocol — and this repository has no video wire family.
A `chat` row for a video model would advertise a capability dispatch cannot serve, so the catalog carries
only the five chat ids. Adding video means a new wire family and a job-polling dispatch path, not a catalog
row.
**`zcode/` — the ZCode start-plan lane.** A second Z.AI-shaped row that is *not* the paid API: the
credential is the plan JWT the ZCode desktop login mints, and calls are metered against the grants the
account already owns. Three properties make it unlike every other spec:

- **The `system` field is a gate.** The plan lane inspects it as content and requires exactly three blocks —
  the CLI prefix verbatim, the canonical stable text byte-exact (leading newline included), then the
  caller's own prompt — refusing anything else with `405 {"code":3012}` regardless of headers. The captured
  text lives in `zcode/identity.ts` and `buildZcodeSystem()` is the only builder; `prePayload` replaces the
  encoder's `system` array wholesale, after the Messages encoder has already hoisted `system`/`developer`
  turns out of `messages[]`, so the caller's words can only land in block 3.
- **Signing headers must be absent.** `x-client-sig` / `x-client-pow` / `x-app-id` authenticate but route the
  request onto the paid lane, which answers `429 {"code":1113}` even with a full plan balance.
- **The identity asset is client-version-tied.** `ZCODE_APP_VERSION` and the captured text are one unit; a
  desktop-app update that starts returning 3012 means re-capture the blocks and bump both together.

`zcode/zcode-oauth.ts` is the device flow: init is a JSON POST authenticated by a random bearer,
the poll is a `GET` carrying the flow id in the path with the server's `poll_token` as the bearer, and
`ready` carries the plan JWT in `data.token` alongside the vendor `zai.access_token`/`refresh_token`
pair. The plan JWT has **no `exp` claim** (claims are `{user_id, token_version, sub, iat}`), so the
recorded expiry is the flow's own lifetime — stamping a fabricated hour would make the refresh sweep
discard a credential that is still valid, which is the exact defect the lane's reference
implementation had to fix. A stored credential is either the bare JWT or the OAuth envelope
`{planToken, accessToken, user}`; `zcodePlanToken()` accepts both so a pasted token and a logged-in
account reach the lane identically.

`zcode/zcode-claim.ts` reads and claims the time-boxed campaigns the plan advertises. The list is the
union of `billing/preview` and the `claim_zcode_plan` buttons inside `marketing/touch` deliveries
(depth-bounded walk over untrusted JSON), and claiming is captcha-gated upstream: `code 3007` is
reported as `captcha_required`, never as a generic rejection.

The gate is solvable in this dashboard. The desktop app does not solve the challenge itself — it reads
`client/configs` and renders the vendor's Aliyun widget, then returns the token as
`x-aliyun-captcha-verify-param` (with `x-aliyun-captcha-verify-region`) on the claim. Both halves are
implemented here: `fetchZcodeClaimVerificationConfig()` reads `data.configs.captcha`
(`{enabled, prefix, region, sceneId, skip_model_request}` — live: enabled, prefix `no8xfe`, region `sgp`,
scene `11xygtvd`), the dashboard loads the same SDK with those values, and `claimZcodePlan()` takes the
solved token and sends it in that header pair. Telling the operator to "claim it in the desktop app" was
therefore wrong: it pointed at an application that is not special and is usually not installed.

The widget cannot run inside the dashboard document. The dashboard is served with `script-src` limited
to its own bundle, and the widget needs remote scripts, its own stylesheet and icon font, remote frames and
region-scoped challenge hosts. Widening the dashboard policy would weaken every screen to buy one dialog, so
the challenge lives in its own document: `dashboard/claim-captcha.html` plus
`dashboard/captcha/claim-captcha.ts`, built as a second Vite entry, served with
`claimCaptchaContentSecurityPolicy()`. The dashboard policy stays exactly as strict as before and only gains
`frame-src 'self'`. The page holds no credential, calls no console API, and returns one value — the solved
token — to its opener over `postMessage`; the dashboard performs the claim.

The allowlist in that page's policy was measured, not guessed. A first pass allowed only `o.alicdn.com`,
and the widget rendered nothing while reporting its own "Network Err. Please refresh" panel — a message that
names the network while the cause is a policy block. A real Chromium load of the deployed page then named the
hosts: `o.` boots the SDK, `g.` and `x.` serve its dynamic JS, CSS and fonts, and the challenge itself is
region- and prefix-scoped — measured `no8xfe.captcha-open-southeast.aliyuncs.com` for this account's scene,
plus `upload.` and `cloudauth-device-dualstack.` siblings. That family is templated, so `https://*.aliyuncs.com`
is matched by domain; enumerating regions would break the moment the vendor adds one. After those entries the
same probe reported zero CSP failures and a live challenge frame.

One more trap worth recording: a page placed in `dashboard/public/` ships byte-for-byte, so a `.ts` file there
is served as raw source and the browser never runs it. The page is a Vite entry for that reason. And the SDK's entry point is the global `initAliyunCaptcha(options)` callback, with the scene id in
`SceneId` and `region`/`prefix` set on `window.AliyunCaptchaConfig` before the call; it is not an object with
an `init()` method, and treating it as one is the other way to get a load error against a script that
downloaded perfectly.

An enabled gate and an absent one are different states, and the reader keeps them apart: a missing
`captcha` object returns `enabled: false` instead of rendering a widget for a challenge the vendor is not
asking for, and the verify headers are omitted entirely rather than sent empty — the gateway rejects an
empty value as a malformed challenge instead of reading it as "none supplied".

Both surfaces are vendor-filtered, and the strongest filter is the client version
the lane claims. A campaign the vendor does not send cannot be recovered by guessing, but an
empty answer is not proof that no campaign exists — it can mean the request presented an app
version the vendor no longer serves campaigns to.

> **Koreksi.** An earlier revision of this section concluded from an empty
> `deliveries` list that the vendor simply did not send the account a campaign,
> and recorded that as settled. That was wrong, and the sweep behind it missed
> the answer: it tested 3.16.3, then 3.17.0, 3.18.0 and up, but never 3.17.2.
> Re-measured with 3.17.2 on the same account, `marketing/touch` returned a live
> delivery (`zcode-v3-start-plan-1109`, "ZCODE GLOBAL BUILD", 300,000,000 token
> grant), while 3.16.3 returned `deliveries: []`. The gate is the claimed client
> version, and the lane was pinning the wrong one.

That is why the two versions are separate constants: `ZCODE_APP_VERSION` is the inference
identity, locked to the captured system prompt and changed only by re-capturing the blocks;
`ZCODE_CAMPAIGN_APP_VERSION` is what the billing and marketing faces claim, and it must track a
client version recent enough to still be served campaigns. Folding them together would either
break inference (raising the inference version without re-capturing the prompt) or keep campaigns
invisible (lowering the campaign version to match the prompt), which is exactly the defect this
split removes. The claim lane pins the version as a literal in its test, so a silent downgrade
fails instead of rendering an empty section.

`zcode/zcode-quota.ts` reads grants, not a single percentage: `billing/balance` answers plan definitions
plus usage and needs a UUID `x-device-mid`, while `billing/current` carries definitions only and must be
sent with bare auth because the control headers empty its payload. `zcodeDeviceId()` derives that UUID from
the credential (the same determinism `qoderMachineIdFromPat` uses) so a restart does not present itself as a
new device. Grants are rendered one window per entitlement, and an entitlement defined but unused still
renders. An account can hold several plans at once (a referral grant beside a start plan). Those are
two entitlements, so the result keeps them apart: each window carries its granting plan in `group`, and
the account-level `plan` names the plan holding the most grants. It must never join the names into
`"A + B"` — that rendered two plans as one plan by that name, and the operator could not see which pool a
figure came from or that a second plan was being counted at all. Both plan surfaces are read through
`getJsonWithRateLimitRetry`: the vendor answers a burst of reads with `429` and an empty body, and reporting
that refusal as the account's quota told an operator holding a live plan that the account had none.

A grant can also be **scheduled**: the plan is `active`, its size is known, and the vendor still refuses
every request until the entitlement's `effective_at`. Measured on a live claim — plan `active`, `grant_units`
300000000, `effective_at` three hours in the future, `balances` empty. That instant travels through as
`availableAt` on the window, and the dashboard reports it as `Pending <day> <time>` in both Quota Management and
the claim card. Without it the card drew an empty bar under a bare `limit 300,000,000`, which reads as a broken
readout: the grant is neither missing nor spendable, and only the schedule says so. A window with no
`effective_at` reports `null` and renders exactly as before.

A plan whose every grant is spent is still reported by the vendor, but it grants nothing.
`isQuotaExhausted()` (in `quota/quota-contracts.ts`) is the one predicate for that state, and the projection
carries it as `exhausted`: the claim card hides a spent grant block and the quota list drops a spent account
from its default view while keeping it reachable under the `Spent` filter. The predicate is deliberately
narrow — a read error, an empty window list, or any `null` percentage means the balance is *unknown*, and an
unknown balance must never be presented as "used up", because that would hide an account that still has
capacity.

The plan lane reports a spent balance as `HTTP 200 {"code":1005,"msg":"exceed quota limit"}` — no
`error` field, no completion shape. That body used to decode as a completion with no content, so the client
received `content: null` with `finish_reason: "stop"` in about 0.3 s: a silent empty answer that reads as the
model being slow or broken, while the real cause was dropped. The adapter now treats any non-zero `code` in an
otherwise shapeless envelope as an upstream quota error, so the answer is `429` with the vendor's own message.
This is why a claimed 300 M grant that the balance endpoint does not report shows up as an empty reply rather
than a quota error.

`ZCODE_MODELS` declares its own limits and vision. The base catalog keys these ids under `zai`, so a `zcode`
lookup misses and every row would inherit the shared defaults (200k context, 64k output, no image input) while
the plan lane serves 1M context / 128k output — a live request carrying 259k prompt tokens was accepted, which
a 200k ceiling could not have done. Vision is declared per row for the same reason it cannot be inferred: sent
one 512×512 image, `glm-5.3-flash` described the shapes correctly and `glm-5.3` reported seeing a blank page,
and the base catalog agrees (`zai/glm-5.3` lists text-only input). Claiming it on both rows would strip the image
at preflight for one model and hand it to a model that cannot read it on the other.

**Bespoke adapters** stay hand-written classes implementing `ProviderAdapter` when the wire is outside the
factory's reach, each carrying a `Factory-blocked` or `Bespoke by wire protocol` header comment naming the
reason: `anthropic.ts` (Messages envelope + `x-api-key`), `gemini.ts` (per-model `:generateContent` RPC +
`x-goog-api-key`), `claude-code/claude.ts` (the assistant CLI fingerprint: Stainless identity headers, beta negotiation, CCH billing, and a persisted per-install `device_id` in `metadata.user_id`), `codex/codex.ts`
(Responses envelope + session headers; `protocol/request/codex.ts` emits tool results from both Chat `tool` and Messages `user` turns as `function_call_output` with the matching `call_id`), `cursor/` and `devin/` (Connect+protobuf), `qoder.ts` (COSY AES/RSA
signing + enveloped SSE), `commandcode.ts` (NDJSON thread/config envelope), `gemini-cli.ts` (Cloud Code
Assist `{project, model, request}` envelope on a fixed RPC path), `vertex.ts` (Gemini payload on a
project-scoped path with a service-account/ADC token chain), `agentrouter.ts`, `cloudflare.ts`
(composite `{apiKey, accountId}` credential), `kimi/kimi.ts` (Messages envelope reusing the shared Claude
pipeline).

`qoder.ts` serves both Qoder sites. The COSY codec — RSA-wrapped AES key, alphabet-scrambled body,
`{statusCodeValue, body}` envelope — is identical between them, so `QoderRegion` selects the host set, the
job-token endpoint, and the model catalog together rather than forking the implementation. The catalogs are
deliberately separate: the CN gateway bills its own Qwen/GLM generation behind `qmodel_38max`, `qfmodel`,
`gmodel` and `gfmodel`, does not carry intl's `qmodel_preview` or `gm51model`, and silently downgrades an
unknown key instead of rejecting it — so a shared catalog would send the wrong SKU without an error.

Qoder's enveloped SSE status codes are normalized inside `qoder.ts` at the integration boundary through the shared
`statusToGatewayErrorCode` table, tagged `origin: "upstream"` because the status came from the provider's own envelope.
The adapter used to keep a private copy of that table which mapped every 5xx to `proxy_unreachable`; that both mislabelled
an upstream outage in the public envelope and degraded the network pool, since `pool-health-machine.ts` treats
`proxy_unreachable` as a pool fault.

**Qoder's body is an agent request, not a chat request.** `agent_chat_generation` is the CLI's own endpoint, so the
adapter sends what the CLI sends: a leading system turn carrying the client's agent prompt (`qoder-system-prompt.ts`,
byte-identical to the shipped text), a `business` envelope (`product`/`version`/`type`/`id`/`name`/`begin_at`/`stage`),
`model_config` with the catalog capability flags, tool declarations as OpenAI `function` entries, and the caller's
generation controls under `parameters`. Three properties of that shape are load-bearing and none is cosmetic:

- **Key order is part of the request.** The gateway fingerprints the serialized body. The same fields in a different
  order are answered by holding the request in the model queue (`10605`) instead of serving it, which reads as a
  provider outage. `buildQoderRequest` emits the native order and the test suite pins it.
- **The agent prompt is the calling channel's identity.** With tools declared but no agent prompt the model answers
  that it has no such tool and never emits a `tool_call`; the caller's own system text therefore rides *after* the
  vendor prompt instead of replacing it.
- **The thinking switches are per-model enums.** Each catalog row publishes its own accepted ladder and its own
  default, and only some rows publish a `disabled` arm. `qoderResolveEffort` clamps a requested tier upward into the
  model's ladder (an out-of-ladder value is dropped silently upstream, which reads as "the client asked for high and
  got the default") and honours `none` only where the model can actually switch thinking off. The switches are sent
  only when the caller named an effort; a default run carries `max_tokens` alone and the server applies the model's
  own default.

A `10605` envelope is model backpressure, not a dead credential. Two behaviours depend on that distinction, and both
matter because a Qoder deployment often holds exactly one PAT:

- **The adapter waits it out.** The official client resends after the delay the envelope names, and the adapter does
  the same, bounded by the request's own deadline: same `request_set_id`, fresh `request_id`/`chat_record_id`. A
  single-PAT provider has no sibling to rotate to, so failing the request would fail the only account that can serve
  it. When the budget runs out the error says how many attempts were made and for how long, so an operator can tell a
  throttle from a bug.
- **The failure is provider-scoped, not account-scoped.** `capacity_exhausted` with `rateLimitScope: "provider"` keeps
  the account healthy in routing: it is retried, never parked as a bad credential.

The device identity presented with the PAT is derived from the PAT itself (`qoderMachineIdFromPat`), not generated per
process. Qoder binds a PAT to the machine that first exchanged it and throttles on device count, so a random id per
restart makes a healthy credential look shared: every model then answers `10605` with `subCode: RESOURCE_LIMIT` while
the quota endpoint stays perfectly healthy.

Tool-call streaming repeats the call id and name on every fragment. Qoder names a call only on its first delta; a
continuation that invents a placeholder id reads downstream as a second, nameless call, and the assembled call arrives
with an empty `id`/`name` that no client can execute.

An image turn fills `content` *and* `contents` with the same part array. The CLI builds one array and assigns it to both
fields, and the upstream reads `contents` when a turn carries an image: a text-only mirror leaves the image invisible
and the model answers that nothing was attached, even though `content` holds it. `chat_context.imageUrls` stays `null`
— it is not the image channel — while `chat_context.text` must carry the turn's instruction, because that is what the
model reads.

`qoder-quota.ts` reads the account's plan and credit balance from `openapi.qoder.sh`, which authenticates with a
short-lived job token minted from the PAT (`/api/v1/jobToken/exchange`, cached for the process). The plan endpoint
reports paid tiers under one indistinguishable `personal_professional` label, so the display name is derived from the
credit total instead of the tier string; a trial keeps the name the API returned.

`qfmodel` is the one row the catalog prices at zero (`is_free`); it is declared
`free: true` so billing reports the tier's real price instead of the base
catalog's rate for the underlying model. The same flag is read by discovery, so
a sync cannot reintroduce a price the upstream does not charge.

`discoverQoderModels` reads the live `chat` catalog through the same COSY-signed GET the CLI issues, so the console can
sync a new or retired model without a release. The static `QODER_MODELS` list remains the dispatch contract — it is
what a route resolves against when no sync has run.

| Directory | Shape | Contents |
|---|---|---|
| Single-file (`openai.ts`, `gemini.ts`, `openrouter.ts`, …) | `*_SPEC` or adapter class, plus a `*_MODELS` catalog where the provider ships one (openrouter relies on live discovery) | Whole provider contract; `loadAdapter` imports it directly |
| `claude-code/` | `claude.ts` + `claude-{betas,cch,compatibility,credentials,fingerprint,oauth,quota}.ts` | Header/credential/beta/billing policy split by concern |
| `codex/` | `codex.ts` + `codex-{device-code,errors,headers,identity,oauth,quota}.ts` | Identity + headers + error + OAuth/refresh split; one turn-metadata serialization is reused in the header and request body |
| `cursor/`, `devin/` | dispatch + `catalog.ts` + `*-oauth.ts` + `*-quota.ts` + `generated/` | Protobuf wire; hand-written wiring only outside `generated/` |
| `antigravity/`, `cline/`, `kimi/`, `grok/`, `muse/` | `<name>.ts` + `<name>-{oauth,quota}.ts` (+ `shared`/extra splits where the provider needs them) | OAuth login, quota parser beside the adapter |
| `buddy/` | `codebuddy.ts` + `codebuddy-{cn,oauth,quota,shared}.ts`, `workbuddy.ts` + `workbuddy-{oauth,quota,shared}.ts`, `buddy-{catalog,chat,oauth,quota}-shared.ts` | Tencent buddy family (provider IDs `cb`, `cbcn`, `workbuddy`): cn variant split, per-brand headers, shared Tencent payload/quota/oauth/catalog kernels, plus `buddy-checkin.ts` (daily check-in + growth activity report) for the `daily-checkin` worker |
| `zai/` | `spec.ts` + `zai-quota.ts` | Minimal pair: declarative spec plus one quota parser |
| `qoder.ts` + `qoder-quota.ts` + `qoder-system-prompt.ts` | adapter, credit/plan collector, and the shipped agent prompt as its own module | The prompt is data (16 KB of text), so it stays out of the adapter's logic; the quota collector shares nothing with dispatch but the PAT and the job-token exchange |

The CodeBuddy family (`buddy/`, provider IDs `cb`, `cbcn`, `workbuddy`) shares `buddy-chat-shared.ts`, `buddy-quota-shared.ts`,
`buddy-oauth-shared.ts`, and `buddy-catalog-shared.ts`. The last owns the seven-field `BuddyRawEntry` tuple
and `makeBuddyModel`, because the intl/CN/WorkBuddy static catalogs describe their rows identically and
differ only in the wire endpoint the row targets (WorkBuddy's base URL carries no version segment, so it
passes `WORKBUDDY_CHAT_PATH` explicitly). Identity headers stay per provider — `codebuddyHeaders` and
`workbuddyHeaders` send genuinely different bytes. All three variants (`cb`, `cbcn`, `workbuddy`) share the upstream chat contract —
mandatory `stream`, `reasoning_summary` only with a `reasoning_effort`, agent-field stripping — and run the same
message-envelope tail (`finalizeBuddyMessages`: coalesce consecutive `user` turns, drop empty-content turns the
upstream rejects with `11151`, guarantee a leading `system` turn for `11128`), so those rules live once. The CN
variant additionally neutralizes a system turn that carries a *foreign agent identity* (another vendor's CLI
prompt, matched by content); an operator injection or client system prompt of any length is preserved, because
length alone is not evidence of a foreign identity. A request
bound for any of the three additionally drops incomplete tool rounds in the preparer (`dropIncompleteToolRounds`):
the buddy gateway rejects a partial batch outright with `11148`, where the generic policy synthesizes an
error-labeled placeholder result for strict Anthropic/Gemini wires. They share the Tencent billing-meter
envelope (`data.Response.Data.Accounts[]`), so `buddy-quota-shared.ts` owns the refill vs bonus split, cadence
labels, and bonus numbering, while each `*-quota.ts` keeps only its endpoint, identity headers, and display
name. Their device-login endpoints answer one `{ data: { accessToken, refreshToken, tokenType, expiresIn } }`
envelope read by `buddy-oauth-shared.ts`. That module owns the whole device login — the state POST, the
token poll that answers the `11217` pending code, the refresh POST, the identity header set, and the JWT
account label — as one `BuddyOAuthClient` parameterized over a `BuddyOAuthVariant`, so each `*-oauth.ts`
holds only its variant: endpoints, domain, platform, user agent, and envelope-code reading
(`strictResponseCode` for CodeBuddy, `coercingResponseCode` for WorkBuddy's gateway, which answers a
looser envelope).

The intl gateway's channel verification rejects any request without the
`X-Conversation-ID` / `X-Conversation-Request-ID` / `X-Conversation-Message-ID` header family
(HTTP 400, code `11128` "conversation id missing") and mirrors the message id in `X-Request-ID`.
The same gate covers WorkBuddy: sending only `x-conversation-id` there is answered with `11128`
"request illegal" plus the "not sent from an official client" tip, which reads like a content
block but is purely a missing-header rejection. `codebuddy-shared.ts` owns that in
`withConversationHeaders`, and both `codebuddyHeaders` and `workbuddyHeaders` route through it:
a caller-supplied inbound
`x-conversation-id` passes through verbatim, otherwise the id derives stably from the canonical
session identity (`stableUuidFrom`, sha1-based v5-shaped UUID) so retries and sibling accounts keep
one conversation; the request/message ids are fresh per dispatch. Code `11128` is overloaded — it
also reports "first message is not system prompt" (a body-shape problem the message-envelope tail
already prevents) — so the error mapper in `src/transport/failure-policy.ts` branches on the message
and names the gate in the failure text instead of leaving a bare `invalid_request`. For the same
reason the account-health classifier excludes `11128` / "channel verification" from the buddy
`policy_blocked` rule: that rule parks a healthy account for 24 hours, which would hide a
header-contract bug behind a "content policy" label.

**Protobuf dirs.** `cursor/generated/agent_pb.ts` and `devin/generated/**` are `buf generate` output
(protoc-gen-es) — never hand-edit; regenerate from the vendor proto source and update `.codegen-stamp` (check
the current prefix with `head -c 8 src/providers/integrations/.codegen-stamp`). Only the adjacent hand-written
modules are edited for those providers.

**Version pins.** CLI-impersonating providers use the shared `operations/client-versions.ts` table (backed by
`createClientVersionResolver` and `provider-version-cache.ts`); each entry defines its key, fallback,
`minVersion` guard, and sources, and resolution is always discovered → pinned fallback so dispatch never
blocks on the npm/vendor lookup. Keep provider-specific fingerprint parsing beside the table only when the
upstream identifier is not a normal version source. `opencode` carries `minVersion: "1.18.0"` for the same
reason the fallback sits above it: the free gate answers `426 UpgradeRequired` below that floor, so a
registry publishing an older artifact must be discarded rather than stamped on a dispatch. A version
resolver that can move a client backward is a resolver that can break every request.

**Where each pinned fallback comes from.** The table below records the lookup for every entry, so refreshing a
pin is a fetch rather than a hunt. `client-versions.ts` is the single source of truth for the *values*; this
table records only *where they were read from*.

| Entry | Source | Read |
|---|---|---|
| `qoder` | `registry.npmjs.org/@qoder-ai/qodercli/latest` | `version` |
| `opencode` | `registry.npmjs.org/opencode-ai/latest` | `version` |
| `commandcode` | `registry.npmjs.org/command-code/latest` | `version` |
| `grok` | `storage.googleapis.com/grok-build-public-artifacts/cli/stable`, then `registry.npmjs.org/@xai-official/grok/latest` | plain-text version, then `version` |
| `clineClient` | `raw.githubusercontent.com/cline/cline/main/apps/vscode/package.json` | `version` (the **extension**, not npm `cline`) |
| `clineSdk` | `registry.npmjs.org/@cline/sdk/latest` | `version` / `dist-tags.latest` |
| `codex` | `registry.npmjs.org/@openai/codex/latest` | `version` |
| `workbuddyClient` | `workbuddy.ai/v2/update?platform=workbuddy-win32-x64-user` | `productVersion` (four-segment build) |
| `workbuddyCli`, `codebuddy` | `registry.npmjs.org/@tencent-ai/codebuddy-code/latest` | `version` |
| `kimiCli` | `pypi.org/pypi/kimi-cli/json` | `info.version` |
| `claudeCli` | `registry.npmjs.org/@anthropic-ai/claude-code/latest` | `version` |
| `claudeSdk` | **no source** — see below | — |
| Antigravity (`antigravity-protocol.ts`) | `antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml` | `version:` line of the electron-builder manifest |
| Devin IDE + extension (`devin.ts`) | `docs.devin.ai/desktop/releases` and the VS Code Marketplace entry `Codeium.codeium` | release list, and the extension's `version` |

The Marketplace entry is queried over its public API — no key needed:

```bash
curl -s https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery \
  -X POST -H "Accept: application/json;api-version=7.2-preview.1" -H "Content-Type: application/json" \
  -d '{"filters":[{"criteria":[{"filterType":7,"value":"Codeium.codeium"}],"pageSize":1}],"flags":914}'
```

Two pins cannot be fetched, and both are deliberate:

- **`claudeSdk`** is the `@anthropic-ai/sdk` version *bundled inside* the Claude Code release. The npm package
  is now an ~184 KB installer wrapper (7 files) and the platform packages ship a compiled binary, so no
  metadata states it. Read it from the binary: `ne="<version>"` is the value interpolated into
  `anthropic-sdk-typescript/${ne} userOAuthProvider`. `client-versions.ts` has no `sources` for this entry by
  design — a discovery source would have to parse a ~226 MB executable at runtime.
- **Devin IDE / extension versions** have no manifest: the Windsurf/Devin update endpoints answer 401 or render
  client-side, and the npm packages named `windsurf` / `devin-cli` are `0.0.1` placeholders. The extension
  version comes from the Marketplace query API for `Codeium.codeium` (display name "Windsurf Plugin"); the IDE
  version from the Devin Desktop release notes above, which is the page the download site links to as "View all
  releases". Bump the IDE and extension pins together — they ship as a pair.

Rules: `base_url` comes from `BUNDLED_PROVIDER_METADATA` via `providerBaseUrl()` — adapters that need to
override it (Cline, Grok Build, Muse Code, CodeBuddy, WorkBuddy) set it explicitly, usually to the same
manifest value. Adapters read auth only from
`context.credential`, never ambient config; `anthropic.ts` additionally rejects non-`api_key` credential
kinds. `ensurePayloadModel()` in `integrations/configured-provider.ts` backfills `payload.model` from the dispatch
candidate; a missing model is a 400, never an empty string. OAuth credential JSON envelopes are unwrapped at
dispatch (muse, zai) and never forwarded verbatim when `credential_forwarding: "never"` is set. Adapter test
fixtures live under `test/helpers/provider-dispatch.ts`; this directory holds no test-only module.

## How to extend

Adding a provider — checklist:

1. Metadata row in `provider-metadata.ts` (`id`, `displayName`, `baseUrl` + optionals).
2. Capability entry in `default-registry.ts: PROVIDER_CAPABILITIES` (the `satisfies` record forces it).
3. Adapter module: `createApiKeyAdapter` spec for OpenAI-compatible hosts, bespoke adapter otherwise — prefer
   a single-file `ApiKeyProviderSpec` unless the `Factory-blocked` wire comment applies.
4. Optional `*-oauth` / `*-quota` / discovery modules.
5. Static catalog via `defineModel` (`loadModels`).
6. For CLI-gated upstreams, add the provider entry and fingerprint extractor to `operations/client-versions.ts`.
7. Verify with `bundledModelCatalog()` + `seedBundledModels()` — conflicting endpoint paths throw, which is
   the signal to fix the registration.

Rules: keep provider imports lazy (dynamic `import()` per capability — protobuf adapters must stay off the
startup path); never cache credential-scoped discovery; never reset operator `enabled` in the seeder; never
hand-edit `generated/` protobuf output.

Per-subsystem extension rules: OAuth clients implement `OAuthLoginClient` (or extend `oauth-client.ts`),
register through `loadAuthentication`, and rely on `oauth-refresh-service.ts` — do not build a second refresh
path; declare a JWKS URL as `providerJwtVerification` rather than adding ad-hoc crypto. Simple
percentage-window quotas add `parseQuotaWindows` rows in `integrations/<name>/<name>-quota.ts`; bespoke shapes
write a dedicated parser with the shared guards and return `ProviderQuotaResult`; key-only providers need no
collector — `probeApiKeyConnectivity` is the account test. New discovery paths reuse
`fetchOpenAICompatibleModels` plus `modelsDevCatalog` — refresh the offline `base-models.json` snapshot with
`scripts/ci-generate-models-dev-snapshot.ts` when models.dev data goes stale, and add the provider id to
`MODELS_DEV_PROVIDER_IDS` if its models.dev filing name differs from ours, since the `ModelsDevCatalog` API
stays unchanged — probing and syncing
come free through `ProviderProbingService`. New catalog rows go through the seeder, new cacheable lookups
through `getCachedVersion` / `getCachedModelDiscovery` (never a bespoke `Map` with its own TTL), and new
failure modes through `classifyAccountError` categories — not inline status checks at call sites.
