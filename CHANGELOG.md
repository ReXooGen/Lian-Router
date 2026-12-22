# Changelog

## 2.4.40

- Keep `VersionUpdateControl` hook order stable while launcher status loads, preventing React error #310 in the local console.

## 2.4.39

- Return to the interactive menu after a successful gateway update, without
  requiring Ctrl+C or offering the same update again.

## 2.4.38

### 12ZX bundled provider

12ZX joins the bundled providers: Responses-only wire, vendor sessions with
browser login, balance/key renew, check-in and auto-claim, points exchange,
batch cookie linking, and a quota card with expiry countdown. Tool payloads
are normalized for the upstream decoder (`force_stream`, `defer_loading`
strip, malformed tool property repair, non-object `reasoning` strip).

### Xingchi queue-full and Claude identity

Xingchi's shared gateway `429 gateway_queue_full` now cools for 2 seconds and
retries on the same candidate instead of parking every account for 15 minutes.
Claude models receive the Claude Code identity block on the Messages wire when
the caller did not send it.

## Unreleased

### A refused image no longer disables the account

FreePi CLI answers a request carrying an image with HTTP 403
`type=authentication_failed` and "image input is not available for this
account". The status and the `type` both read as a rejected credential, so one
image put the account on `disabled` and removed every text model it served from
rotation — the operator saw a working model become unusable and had to re-enable
the account by hand.

`mapUpstreamHttpError` now recognises prose that refuses a *modality* and
reports `capability_unsupported` 400 with `capability: "image"`, without
`credentialEvidence`. The account keeps serving text, and the refusal names the
part instead of blaming the key.

## 2.4.37

### Freepi dashboard sessions

Link a signed-in Freepi dashboard to the gateway and read the vendor's own
numbers instead of a snapshot taken by hand. A linked session stores the Clerk
cookie bundle encrypted at rest, per tenant and email, and every read fails
closed: a bundle that no longer answers reports `needs_login` rather than a
stale allowance or an invented zero. The provider card gains **Link session**,
**Forget**, the live daily allowance with resets timer, the usage counters and
the account's API keys (prefix only). Registration keeps the referral code in
the link, and **Login** goes to the plain sign-in page instead of the referral
URL.

### Freepi CLI provider

`freepi-cli` joins the bundled providers with its own catalog: discovery reads
the CLI origin's `/client-version` roster instead of `/v1/models`, which is a
404 there, and falls back to the bundled model list when the fetch fails.

### Probes retry a stream-only request shape

Some hosts refuse the non-stream shape with an opaque `400`. The probe now
recognises the "only accepts streaming requests" sentence and retries the model
once with `stream: true` before spending the account, on any wire family — not
just Responses. The adapter hook that frees a spent upstream handle may now
answer asynchronously and hand back the error the attempt loop should see.

### Xingchi limit corrections

`gpt-6` and `gpt-5` limits are corrected together so a card no longer reports
one family's numbers for the other, and the badge no longer overstates where the
metadata came from.

### Freepi account cards

Freepi now shows account health and traffic, manual local allowance snapshots,
and a grouped catalog with copyable CLI commands.

### Sidebar

Keep the sidebar brand header compact: align the fixed-size logo with the name
and version/update row. Show successful check details in the button tooltip and
announce explicit checks without persistent multiline status.

## 2.4.33

### Sidebar update check and release notes

The sidebar offers **Check for update** beside the running version. A successful
GitHub release check changes it to **Update** when a newer compatible release is
available. Hover or keyboard focus shows fetched release notes, with a link to
the release. Update opens the launcher-managed install confirmation and progress
flow; manually started gateways can check metadata but cannot replace themselves.

### Overview compression and Local remote support

- Add per-tenant RTK tool-result pruning and PonyTail system directives, each
  independently opt-in with Lite, Full, and Ultra strengths. Overview saves the
  preferences used by canonical request dispatch on both Local and VPS and
  warns about potential answer-quality loss while compression is enabled.
- Consolidate Local tunnel controls into Remote Support with cloudflared and
  Tailscale. Remove the Gateway Endpoint Tunnel switch and old tunnel API.
  Remote support requires explicit Local deployment mode and operator-level
  authorization; VPS exposes neither a working remote-support API nor controls.
- Missing tunnel tools and Tailscale login/readiness failures are actionable
  errors, never simulated success. No third-party tunnel agents are installed
  automatically and unrelated Tailscale serve handlers are preserved.

### DNS recovery after network changes

Upstream hostname lookups now use the operating system resolver so they follow
the current network configuration after sleep, Wi-Fi changes, or VPN changes.
DNS failures return a retryable network 502 instead of an invalid-request 400;
request cancellation remains 499 and SSRF address validation remains enforced.

### Windows tray startup

Fixed a tray icon initialization failure that could show “The target argument
must be of type Buffer or Uint8Array. Received an instance of TypeError” after
the launcher console disappeared.

## 2.4.32

### Keep-alive & idle socket stability

- `LIANROUTER_SERVER_IDLE_TIMEOUT` now defaults to `255` (Bun's per-socket ceiling) and proxy `/v1/*` and console `*/stream` routes disable Bun's socket idle timeout (`server.timeout(request, 0)`) so long upstream reasoning silences and SSE streams do not drop with `ECONNRESET`.
- Streaming dispatch emits SSE `: keepalive` comments every 15s even while awaiting the next upstream chunk during upstream silences.
- Direct `pinnedFetch` egress bypasses `http.globalAgent` / `https.globalAgent` pooling (`agent: false`) so non-idempotent POST requests never hit `ECONNRESET` on stale pooled upstream sockets.
- `cli/src/control-server.ts` sets `idleTimeout: 0` and sends `: ping` heartbeats on `/events` SSE streams.

### Model intelligence reference scores

Provider model cards show a brain icon and intelligence points from the OMP
2026-12-10 snapshot. Exact IDs, supported maker namespaces, Antigravity effort
variants, and known AutoClaw/OpenCode/Cline spellings resolve reference scores.
Unverified model identities or missing scores show N/A. Tooltips distinguish
base-model references from benchmarks of the provider or reasoning deployment.

## 2.4.30

### Antigravity quota shows the groups the account is actually limited by

The Antigravity card read `retrieveUserQuotaSummary`, whose live shape is
`groups[].buckets[]` — one row per model group, each with a weekly and a
five-hour limit. The parser only knew the legacy per-model `quotaInfo` shape, so
the summary produced no windows, the collector fell back to
`fetchAvailableModels`, and the card showed two flat rows ("Google · Quota",
"Claude · Quota") at 100% with a five-hour reset. The summary is now read
directly and reports `Gemini Models · Weekly limit`, `Gemini Models · 5h limit`,
`Claude and GPT models · Weekly limit` and `Claude and GPT models · 5h limit`,
each with its own remaining fraction and reset time — the same four numbers the
vendor's own Usage popover shows. The legacy per-model shape stays as a fallback
for accounts whose summary is empty.

## 2.4.29

### Antigravity request compatibility and model variants

For a bare Antigravity RESOURCE_EXHAUSTED 429 without retry headers or quota
details, preserve all system text and retry once with it moved to the first user
turn. If still refused, return a request-scoped invalid_request rather than
treating the account as out of quota. Explicit quota reset responses retain
their existing handling.

Only explicitly native web_search tools now enable Google's hosted search tool.
Client-defined functions with the same name remain ordinary functions.

Publish all 20 upstream Antigravity deployment variants and use the same
allowlist for live discovery and static fallback. Existing family aliases still
resolve at dispatch but are not added as duplicate catalog rows.

## 2.4.28

### Republished: 2.4.27 never reached the registry

`npm publish` of 2.4.27 reported success but only staged the version, and the
registry then refused every retry with `409 Cannot publish over previously
staged version "2.4.27"` while `npm stage list` showed nothing to approve or
reject — the known npm CLI defect where a publish is staged and the version is
wedged with no stage-id. 2.4.28 carries the same content as 2.4.27, so the
launcher and the gateway archive stay on one version number. No behaviour
changed between the two.

## 2.4.27

### Antigravity publishes only the models this plan can call

The Antigravity catalog was a static list of every SKU the wire had ever served,
so the picker offered deployments that answer `404 Requested entity was not
found` the moment they are chosen. The roster is now exactly the six SKUs a Pro
account serves: `gemini-4-neon-medium`, `gemini-4-neon-high`,
`gemini-4-carbon-medium`, `gemini-4-hydrogen-medium`,
`claude-opus-5-5-medium`, `claude-sonnet-5-5-medium`. All six answer against a
live account.

Live discovery still runs, but it now filters to that curated set instead of
replacing the catalog with whatever the account can see — an account sees
deployments it cannot call, which is how `gemini-4-argon*`, the bare
`gemini-4-neon`/`gemini-4-carbon` aliases, `gemini-3.8-flash-low/medium/high`
and `gpt-oss-120b*` ended up published while every one of them 404s. Family
aliases (`gemini-4-hydrogen`, `claude-opus-4-6`, …) are no longer re-published
as extra rows; they still resolve at dispatch time, so an existing key or combo
that names one keeps working.

### One child key per address, per share template

Enrolling from an address that already held a child of a *different* template
was refused with `shared_key_ip_limit`. The uniqueness rule was global across
templates: `api_keys_active_shared_ip_uidx` indexed `issued_client_ip_key`
alone. Migration `0038` re-scopes it to `(parent_key_id, issued_client_ip_key)`,
which is what the enrollment page always described. The same address can now
join each template it is invited to; a second enrollment in the *same* template
still returns 409, and the constraint name is unchanged so deployed gateways
keep translating the duplicate correctly.

### Share page "Copy key" returns to "Copy key"

`copySecret` set the copied flag and never cleared it, so the button read
"Copied" for the rest of the page's life and looked stuck. It now resets after
1.5 seconds, matching the base-URL and copy-all buttons next to it.

## 2.4.26

### A new install can finish Xingchi onboarding

Three gaps hit the same operator — one who just installed and has nothing
configured yet. All three were introduced or exposed by 2.4.23/2.4.24 and none
of them needed a wrong click to hit.

**Vendor sessions had no way out of the page.** `XingchiVendorSessionsList`
shipped in 2.4.23 with no mount point, so a saved vendor login rendered only
inside the balance card: no "Import Existing Keys", no "Create API Key", no
Reconnect, no Hapus, and the Accounts card above it read "No accounts
connected" while a live session with claimable keys sat on the same page. A
login is not a routing credential — the import path is the only thing that
turns one into the other.

The list now renders at the top of the Accounts card for `xingchi`, with each
session's imported accounts nested under it and unlinked keys in a collapsible
group. `Create API Key` opens the key-creation dialog bound to that session
(`saved_session` mode) instead of starting a fresh browser login, and
`Register Account` hands its verified session to the same dialog.

**Per-user browsers were invisible.** `findLocalBrowser()` only looked under
`Program Files`, so a machine whose Chrome or Edge was installed without
administrator rights reported "no local browser" and hid the entire browser
login. Windows candidates are now resolved from `%LOCALAPPDATA%`,
`%PROGRAMFILES%` and `%PROGRAMFILES(X86)%` at call time, and Brave and
Chromium are included.

**Importing a key left the catalog empty.** The `models` table is authoritative
for routing, so an imported key with no catalog rows answers `model_not_found`
to the first prompt until someone finds "Fetch models". Import and key creation
now run provider discovery before the route snapshot is rebuilt. Discovery is
best-effort: a failed probe reports `routingRefreshWarning` and leaves the
saved credential intact.

A successful login also used to look like it did nothing: the dialog refreshed
the session list only on `complete`, but the session is persisted at `ready`,
so an operator who signed in and closed the dialog saw no vendor account until
the stale window expired. `ready` now invalidates the session query, and the
empty Accounts card on Xingchi names the browser login when one is available
instead of telling the operator to add an API key or OAuth credential.

## 2.4.24

### Xingchi is a bundled provider again

2.4.22 shipped Xingchi as a bundled provider from a branch that was never
merged, so 2.4.23 and every install made from it carry the adapter, the model
discovery, the vendor-session migration and the whole console surface — but no
catalog row. `BUNDLED_PROVIDER_IDS` did not contain `xingchi`, so
`seedBundledProviders()` never wrote it, and a fresh install showed every
provider except the one this fork exists for. The dashboard worked around it
with `PROMOTED_CUSTOM_IDS`, which only helps when a row already exists.

`xingchi` is back in the bundled metadata table with `https://api.xingchiapi.com`
as its base and Responses as its default wire family, and its capability moved
out of the hand-registered block into `PROVIDER_CAPABILITIES`, so the bundled
seed materializes it on a fresh database and `isBundledProviderId("xingchi")`
answers true again. The adapter is unchanged: bearer auth, `omp` client identity
(the vendor answers `403 Unsupported client` to a bare SDK shape), credential-
scoped `/models` discovery, and the 100-assistant-turn fold.

The base URL is the bare origin, not `/v1`. The catalog projection strips a base
path an endpoint already repeats, so a `/v1` base would leave every row on
`/responses` and dispatch it at the origin root. The endpoint map is declared
once in the capability (for the probe layer) and once in the adapter spec (for
dispatch), and `endpoint-map-parity.test.ts` now guards the pair.

### Upgrading an install that created Xingchi by hand

`0037_xingchi_bundled_provider.sql` promotes an existing `xingchi` row in place
before the bundled seed runs, because a custom row with a `base_url` would
otherwise make `registerByokProviders` throw at boot (`BYOK provider ID collides
with a built-in`). The migration clears only the parent's scope, base URL and
routing defaults, and strips the two compatibility keys that were written
against the old base (`endpoint_paths_by_wire_family`, `model_wire_families`).
Accounts, credentials, health, discovered models, disabled-model flags and
routing settings are untouched — a global provider does not make its
tenant-owned accounts global.

Three states fail with an explicit instruction instead of being rewritten: a
case-variant legacy ID, a base URL that is not the vendor's, and a tenant-owned
parent whose accounts or routing settings carry a NULL tenant.

## 2.4.23

### Xingchi import grouping, scoped login actions, and a faster probe

- **Import chips name the vendor group.** The import-existing-keys dialog shows
  each key's vendor group as a chip (`openAI`, `claude`, …) and adds a section
  heading when the listing spans more than one group. The group is display-only
  and is never used as an ID.
- **The shared-vendor block is a disclosure.** "N keys share this vendor
  account" is now collapsed by default, with correct singular and plural
  wording at the counts people actually reach.
- **Login actions are provider-scoped.** `Login with browser` and
  `Register Account` no longer render on non-xingchi provider pages from a
  cached capability.
- **The probe spends 32 tokens, not 1024.** Xingchi probe latency dropped after
  cutting the output budget from 1024 to 32 tokens, moving reasoning effort from
  medium to minimal, and retrying empty content at 256 instead of 1024.
  Truncated reasoning or text now counts as proof the model answered. Median
  latency is 11.57 s against the previous 116.9 s.
- **`joinUrl` stops doubling the version segment.** A base ending in `/v1` no
  longer gains a second `/v1` from `/v1/responses`, and a vendor
  `404 type:"model_not_found"` fails over to an account that lists the model.

## Unreleased

### Antigravity request refusals and mixed tools

Sandbox request-shaped exhaustion now receives the same bounded compatibility
retry as production, without parking a healthy account for fifteen minutes.
Native search can coexist with client functions, and explicit Google retry
delays are retained when a real capacity or rate limit blocks the model.


#### Streamed Responses probe recovery

Opaque non-stream Responses refusals get one bounded same-account streaming retry
before account fallback; the result reports `streamedRetry`.


#### Bounded probe account fallback

Model probes try one additional eligible account after an opaque upstream 400,
without changing structured-error or existing quota retry policy. Results report
the account attempt number; unsuccessful fallback preserves the first refusal.

#### Xingchi browser CDP send failures

A synchronous DevTools Protocol send failure now rejects its command promise
after removing the pending request, so a later socket close cannot surface an
orphan rejection and terminate the gateway.


#### Windows client for an existing VPS console

Adds a portable Rust/Wry + WebView2 console app, separate from the Bun local
gateway launcher/tray/TUI. An offline connection screen saves only a validated
server address, with HTTPS required except for loopback tunnels. The remote
dashboard has no native bridge; WebView2 manages the normal server-cookie session
in a dedicated app profile, with password saving disabled and exact-origin navigation.
`build:desktop` produces a Windows x64 executable and checksum without bundling
Electron, Bun, a gateway, or a fixed browser runtime. The README documents runtime
prerequisites, limitations, configuration, and local-only checks.

### Provider/model-scoped account selection

The API-key Create/Edit form uses an accessible additive provider dropdown instead
of comma input. Account reads and cards follow the explicit provider selection and
trusted provider-owned model catalog identities: selecting only
`xingchi/gpt-6.1-sol` reads only Xingchi accounts without changing saved permissions.
Conflicts stop account loading rather than widening an empty intersection; unknown
or ambiguous routing names need an explicit provider. Hidden saved selections have
an anonymous warning and explicit removal action. Clearing filters restores the
unrestricted roster.

### Account-bound API keys and share templates

Keys can restrict upstream leaf accounts and prefer one selected Xingchi vendor account.
Xingchi selections require verified vendor-key/group metadata and distinct groups within
each login; explicit metadata refresh reconciles legacy leaves by credential fingerprint.
Routing and retries remain inside the selection, public share model lists reflect selected
coverage, and template edits affect future children only. Legacy unrestricted keys retain
their existing routing. Additive migration 0036 introduces nullable policy/metadata columns.


### Xingchi redemption and Dedicated balance separation

The tenant quota API now redeems codes through the SPA-resolved `/api/v1/redeem` endpoint using the tenant-owned session’s stored access token, with bounded single-shot requests and sanitized allowlisted results. Redemption remains separate from the Dedicated-only dialog, which shows on-demand vendor-reported quota rather than topbar-verified currency; ASTRA model context/output/capability metadata is unchanged. No live vendor requests were made.
### Optional Telegram promotion after registration

After the vendor confirms a new Xingchi registration, the dialog offers the owner’s Telegram promotion instructions before API-key creation. Opening the bot is explicit and uses the authenticated same-origin redirect. Continuing or choosing “Not now” does not require joining a channel; key creation still waits for cancellation of the temporary registration flow, while the verified saved session remains available.
### Xingchi keys grouped by vendor account

Provider-detail accounts now use independent vendor dropdowns with connection state and saved API-key counts. Keys join only by `vendorSessionId`; manual or unmatched keys remain in an Unlinked API keys group instead of disappearing or matching by email. Compact nested rows retain existing selection/export and per-key controls behind progressive disclosure; session actions, balance primary controls, and other providers are unchanged.

### Xingchi vendor-key import

Connected vendor-account rows now preview existing vendor key names before importing. Nothing is selected by default; only explicitly checked, available key IDs are submitted. Cancel saves nothing, unavailable keys cannot be selected, and retries reopen selection rather than importing all keys. Metadata and outcome views never expose key secrets; imported keys retain tenant-scoped fingerprint deduplication.

Saved Xingchi vendor rows now offer local-session-only **Hapus** confirmation and same-identity **Reconnect**. Session operations serialize through confirmation and browser-flow completion; reconnect refreshes session/account/quota caches before closing, handles cancellation and status-read failures explicitly, and never creates a key. Import failures now distinguish trusted authentication, network, and unsupported-list-format codes rather than assuming every failure needs sign-in.

### Xingchi API-key onboarding

The provider detail flow can now open an isolated local browser for a manually completed Xingchi sign-in, select account-available groups, configure a key, and save it to the signed-in tenant through the encrypted provider-account store. Flow access is bound to the observed loopback peer, tenant, and console principal; raw vendor credentials remain server-side. Verified with focused mocked routes, disposable PostgreSQL persistence, and a local browser launch/cancel smoke (no live sign-in).


### Xingchi primary accounts retain unselected fallback accounts

Accounts can be independently selected as primary using the persisted `isPrimary`
account patch. Eligible selected accounts are tried before unselected accounts for
the requested model, with the existing provider strategy within each tier. Fallback
round-robin advances only when fallback is reserved; tenant ownership, account health,
model catalogs, egress bindings, retry policy, and attempt budgets are unchanged.
An additive migration preserves existing accounts with no primary selected.

The primary toggle now sits directly after each vendor balance and before Stats, not in a separate routing list. `Jadikan utama` / `Utama` updates every tenant-owned key verified by vendor-session or explicit account IDs, without email/label matching or clearing other primary accounts. Partial saves remain visible and retry the same intended state; child-key Link controls and auto daily are unchanged.
The balance total counts each vendor login once, even when multiple API keys share it.

### A passing probe clears the cooldown that blocked `/v1`

A rate-limit or model-capacity failure cooled the account (or, for capacity with provider scope, the
whole account) while the probe addressed the account by id and never consulted routing eligibility —
so the probe reported healthy and `/v1` kept answering `accounts_unavailable` for the same model.
A successful probe/dispatch now drops the exact `(account, model)` cooldown entry it proved, model
capacity always cools only the pair when the caller names the model, and `accounts_unavailable`
carries `retryAfterMs`/`retryAt` (plus a `retry-after` header) so a harness backs off for the real
remaining window. Cooldown exclusion is also re-evaluated against the wall clock at plan time, so a
cached snapshot cannot outlive the deadline it recorded.

## 2.4.20

### The vendor login solves Turnstile on a virtual display

The password login had two failures stacked on top of each other. It never clicked the Turnstile
checkbox — the widget lives in a closed shadow root, so page JavaScript cannot reach it and the
worker only looked inside a cross-origin iframe — and it ran headless on a server, where the
challenge answers "Verification failed" instead of issuing a token. Measured on the VPS
2026-12-01: headless reaches "Verification failed", `Xvfb` reaches "Success" on the same click.
A Linux host without `DISPLAY` now gets a private `Xvfb` and a headed browser, and the checkbox is
clicked through `Input.dispatchMouseEvent` at the widget's own geometry.

The single 90 s wall is gone as well: launch, page load, Turnstile, submit and capture each have
their own deadline (20/30/60/20/10 s), and a failure carries the step it died in so the dialog can
say which stage failed instead of one opaque timeout. Teardown signals the browser's process group
and reaps by profile path, and the virtual display goes with it.

### Headless hosts can run the vendor login too

The browser lookup only knew `/usr/bin/chromium` and `/usr/bin/google-chrome`, so a Linux server
with Ubuntu's `chromium-browser` (or a snap install) reported "no local Chrome or Edge" and the
Log in button had nothing to drive. Both paths are candidates now, and a host with no `DISPLAY`
launches the browser with `--headless=new --no-sandbox --disable-dev-shm-usage`, which is what a
systemd unit can actually run.

## 2.4.19

### The link dialog's Log in button is never gated on an unresolved probe

The browser check defaulted to "no browser" while its request was still in flight, so the primary
button was disabled and the password tab announced a missing Chrome on a gateway that has one.
Only an answered "no" hides the password path now; an unanswered or failed probe keeps the button
live, names itself as unknown, and offers a retry.

## 2.4.18

### One vendor account is one row

The xingchi card listed provider accounts and vendor sessions as separate rows, so four API-key
accounts plus four dashboard sessions read as eight against an Accounts card that said "4 total".
`provider_accounts` is now the canonical row set: a session binds to a row by the address stored on
that row, or by a label that exactly matches the session email. No fuzzy matching. A session nobody
claims keeps its live balance but renders in a collapsed "Vendor sessions without an API key"
subsection, so the default view is one row per account.

### Email and password log in to the vendor dashboard

The `sk-` key only authenticates inference; quota, check-in and stats live behind the dashboard
session. The link dialog now drives the locally installed Chrome or Edge over the DevTools Protocol:
it fills the vendor form, waits for Cloudflare Turnstile, reads the session from the vendor's own
storage and binds it to the account. A 90-second timebox, a typed error for each failure mode, and a
full teardown that leaves no browser process behind. Pasting a token pair stays available as the
fallback when no browser is installed, and the captured session is stored in the same shape the
existing accounts file uses.

## 2.4.14

### Antigravity model fetches use the account's live roster

Hydrogen requests now use exact deployment IDs, including the default `gemini-4-hydrogen-high`;
they no longer append effort suffixes that the service does not recognize. Fetch models preserves
the account's enabled deployment IDs and metadata, filters disabled deployments, and replaces stale
automatically managed rows. Manual rows and their enabled state remain operator-owned, and the live
roster is retained across restarts. The bundled catalog remains the first-run fallback.

### Windows tray keeps the whole local stack alive

Hide to Tray now waits for a detached owner to publish its control handshake,
keep the tray alive, and pass database-backed readiness before returning to the
terminal. PostgreSQL starts through `pg_ctl` outside the foreground console;
the launcher waits for the starter's exit without waiting on pipe handles
inherited by the postmaster. Tray recovery resolves the sibling npm `cli.js`
entry and restores the original gateway port.

### Restricted console pages can recheck access

The Access Restricted screen now links back through the normal session guard.
After a lockout expires or local dependencies recover, users can check access
again without editing a stale `/console/banned` URL. Authentication and lockout
checks remain enforced by the server.

### Captured prompts and Windows launcher types

Owner-only shared-key activity now extracts captured prompts from the request
inside the payload envelope. Public activity still omits prompts, and turning
capture off hides them from owner detail. Windows tray pointer declarations now
accept addresses returned by Bun's `ptr()` alongside buffers and null.

Release checks also compare migrated database columns and foreign keys with the
canonical schema, freeze time-dependent expiry fixtures, and use the configured
client-version fallback instead of a stale hardcoded version.

## 2.4.13

### A capped upstream no longer kills the conversation it was refusing

The xingchi gateway refuses any request body carrying 100 assistant turns:

```
400 当前会话模型已回复 100 轮，达到上限 … This conversation has reached 100
model turns. Run /compact to continue with a summarized context, or /new to
start a new session. (type=invalid_request)
```

Measured against the live gateway, the cap counts **`assistant` entries** in
`messages`: 99 answer, 100 are refused, an assistant turn with empty content
still counts, and `tool` turns do not. It is stateless — the same body is
refused every time, and a 99-turn body answers immediately afterwards.

That made it a deadlock rather than a limit. Compaction is an ordinary chat
request, so a client that reached 100 turns could no longer ask the model to
summarise the history it needed to shed. Every later turn was refused,
`/compact` included, and the conversation was dead for good. The desktop
client's own retry loop proved it: `Compacting context…` spinning at 27% for
45 minutes, each attempt rejected with the same 400.

`src/transport/translation/turn-cap-fold.ts` folds the oldest assistant turns
into the user turn that preceded them as a plain-text transcript, one turn
below the cap. Nothing is dropped: a folded round takes its `tool` results with
it, so no `toolResult` is left answering a `toolCall` that no longer exists, and
the tail of the conversation keeps its native shape. Folding is applied per
candidate in `handleProviderProxyRequest`, because failover can move an attempt
to a different provider, and only providers with a measured cap are touched.

`CompatibilityProfile.max_assistant_turns` carries the ceiling for providers
that declare one; `GATEWAY_ASSISTANT_TURN_CAP` in the fold module holds the
measured values (`xingchi: 100`).

## 2.4.12

### Appeal console files ZCode tickets, not just CodeBuddy appeals

The Appeal page now carries one tab per appealable upstream. CodeBuddy keeps the
multipart `POST {base}/v2/feedback` shape it had; ZCode files a JSON ticket on
`POST https://zcode.z.ai/api/v1/feedback/ticket` and returns `ZCT-…` instead of a
numeric `feedback_id`.

Three things had to change together:

- **The projection keyed on the wrong category.** The banned-account read only
  matched `policy_blocked_banned`, which the buddy family writes when it
  *disables* an account. ZCode never disables: a plan-lane suspension parks the
  account in a 7-day cooldown and records `policy_blocked`, because the
  credential still authenticates and only the vendor can lift the flag. Both now
  count as restricted.
- **The ticket must be attributed to the account.** The upstream binds a ticket
  to the credential that created it — reading it back with another account's
  token answers `code 1001 target not found`, and an anonymous token sees
  nothing. The sender therefore uses the account's own plan token and sends
  `x-device-mid`, derived from that token, so the ticket carries a device
  identity instead of the empty string the server stores without the header.
- **The verdict re-check needed ZCode's sentence.** A suspended plan answers
  HTTP 405 code 3012 with a sentence rather than a 403, and the same code covers
  a client-shape refusal that says nothing about the account. Only the
  "misusing the Start Plan" sentence marks a declined appeal.

`cb_appeals` gained a `ticket_id` column for the string acknowledgement;
`feedback_id` stays the buddy column. Migration `0029_cb_appeal_ticket_id.sql`
is idempotent and the baseline carries both columns.

## 2.4.11

### A ZCode plan refusal no longer looks like a dead credential

The plan lane answers `405 {"code":3012}` for two verdicts that used to land in
the same bucket:

```
This client is not supported. Please use the official ZCode client.
Your account has been suspended for misusing the Start Plan, such as
proxying it to non-ZCode clients.
```

Neither sentence matched any signal, so both fell through to the generic
fallback and the account looked unhealthy for the wrong reason. The first is not
the account's fault at all — the request shape missed the desktop client's
attestation gate, and the credential is fine. The second is a vendor flag: the
credential authenticates, the account is parked upstream.

They are now separated by the sentence, not the code:

| Sentence | Category | Status | Rotates back |
|---|---|---|---|
| `This client is not supported` | `policy_blocked` | `degraded` | minutes, automatically |
| `suspended for misusing the Start Plan` | `policy_blocked` | `cooldown` (7d) | at the deadline |

Never `disabled` in either case. That state is reserved for a credential the
provider rejected, and no amount of re-logging in lifts a vendor suspension —
parking it there would leave an operator flipping a row by hand for a week.

Measured against one batch of seven active accounts: three answered "not
supported", four answered "suspended". Same code, same headers, same body — the
sentence is the only difference, which is why it is the discriminator.

## 2.4.10

### The launcher stops calling a dead database healthy

`GET /health` answers `{"status":"ok"}` from the listener alone and never touches
Postgres. The supervisor polled exactly that URL, so an install whose database
had died still reported success: the launcher printed its banner, the console
loaded, and every data-plane request failed with
`ECONNREFUSED 127.0.0.1:55433` behind a "Console unavailable" page that blamed a
credential.

The readiness wait now polls `/health/ready`, which reports `db`, `redis` and
`migrations` and answers 503 when any of them is unusable. That is the question
the launcher was always asking; `/health` stays as the liveness probe for
process supervisors, where a database check would restart a healthy gateway.

Measured on this machine with the cluster stopped:

```
GET /health       200  {"status":"ok"}
GET /health/ready 503  {"status":"not_ready","db":"disconnected",...}
```

## 2.4.9

### The tray actually starts on a machine whose Bun predates 1.4.2

2.4.8 was built from a tree that did not contain the fix it shipped next to. On
Windows the tray died before the icon appeared and the operator got a Win32
error dialog instead:

```
Unable to convert 140698721517568 to a pointer
```

That number is the `HMODULE` from `GetModuleHandleW`. It is above 2^32, and the
2.4.8 bundle declared every Win32 handle as `ptr`; older Bun releases only
convert a `ptr` argument from a buffer, `null`, or a small `number`, so
`CreateWindowExW` threw before any window existed. The handles are now `u64` —
the x64 calling convention puts an integer handle and a pointer in the same
register, so the ABI is identical while the conversion succeeds on every Bun
that has `bun:ffi` at all. Buffer arguments stay `ptr`, and a null handle is
spelled `0n` because `u64` rejects `null`.

The same release fixes the console window that opened next to the icon and took
the gateway down when it was closed: `lianrouter tray` handed the session to the
tray host and then blocked, so the console-subsystem image kept a window alive
for as long as the tray ran, and closing that window ended the launcher and its
gateway with it. The launcher now leaves the tray owning the session without a
blocking console.

## Unreleased

### `init` repairs the config instead of refusing it, and startup repairs it too

An install made by an older launcher could not be brought up by the command that
advertises exactly that. `lianrouter init` wrote its file once and then refused
every later run with `refusing to overwrite the existing config file`, and a
config written before `DATABASE_MODE=embedded` existed contains a *commented*
`DATABASE_URL` placeholder plus `REDIS_MODE=normal` with no server — a
combination that cannot boot. The operator's only exit was to edit the file by
hand, which is the step the release was supposed to remove.

`writeStarterConfig` now migrates. An existing file is upgraded in place: a
missing `DATABASE_MODE` becomes `embedded` when no `DATABASE_URL` is set,
`REDIS_MODE=normal` without a `REDIS_URL` becomes `embedded`, and a missing
encryption key is generated. The previous file is kept as `.env.bak-<timestamp>`
and a key that is already present is never regenerated — a new key cannot
decrypt credentials encrypted with the old one. An operator's own connection
string is left exactly as written: `DATABASE_URL` set means that server is used,
and `DATABASE_MODE=embedded` is not added on top of it. A file that already
starts is left byte-identical.

Starting the gateway does the same repair, so `lianrouter` works on an install
that was never `init`-ed at all. `init` remains for the case of wanting a file
without starting anything, and now reports whether it created or updated one.

Verified end to end on Windows against an install packed from this tree: a fresh
root reaches `200 {"status":"ready","db":"connected"}` with `pgdata/` created and
the embedded Redis answering; a root carrying the exact `.env` an earlier release
wrote self-repairs on a plain `lianrouter` run, keeps its key, and writes one
backup; a root configured against the operator's own PostgreSQL is untouched,
byte for byte, and fails only on the server that is not listening.

### `lianrouter stop` actually stops

The command stopped the gateway and left the tray running. A live tray watches
the control port, and a control port that disappears is precisely its
resurrection trigger — so the tray started the gateway straight back up and the
operator's stop was undone seconds later, with the process still serving on the
same port.

`stopServer` now closes the tray first, which removes the watcher, then stops the
gateway. The message says so (`LianRouter stopped (tray closed)`) instead of
implying nothing else was involved.

Measured on Windows from a clean global install: after `lianrouter stop` the
tray and every embedded-postgres process are gone and `/health/ready` stops
answering.

### The tray menu says what the click does

The menu row was hard-coded `Stop Server`, whatever the gateway was doing. A
gateway that was already down offered a stop that had nothing to stop, and there
was no way to bring it back except the console. The row is now
`Stop Server`/`Start Server`, resolved from the gateway's state at the moment
the menu opens, and one command id backs both labels: the host reads the state it
holds, so the action always matches the label the operator read. A restart also
re-renders the menu, and the tooltip refresh is immediate instead of waiting up
to fifteen seconds for its next tick.

`POST /server/start` existed in the control server; the tray simply had no
client method for it.

Measured on Windows against an install packed from this tree: the menu reads
`Stop Server` while the gateway serves and `Start Server` after a stop, and
the labelled click performs the labelled action in both directions.

### A stale `postmaster.pid` no longer blocks the next start

Killing the launcher — a closed console, a crash, `taskkill` — leaves the
embedded cluster's `postmaster.pid` behind, and the next start died on it:
`FATAL: lock file "postmaster.pid" already exists`, with a hint pointing at a
pid that no longer exists. `startEmbeddedDatabase` now waits out the port and
the lock file for up to fifteen seconds each, and when the wait expires while no
postgres process is alive, the lock file is a corpse and is removed. A lock held
by a running postmaster is left alone, because deleting that one would corrupt
the cluster.

Measured on Windows: after killing the launcher and its postmaster, the next
`lianrouter` start reaps the dead lock and reaches `200 {"status":"ready",
"db":"connected"}` instead of the FATAL above.

### The tray session no longer dies with the launcher

Hiding to the tray left the gateway owned by a process that could vanish at any
moment. The exit hook in `supervisor.ts` kills the gateway unless the supervisor
was detached, and the tray path never detached: `enterTrayMode` started the tray
host and then blocked, so the *launcher* still considered itself the owner.
Anything that ended the launcher — a closed console window, a lost terminal, a
crash — therefore took the gateway with it, which is exactly the symptom
"closing it stopped the program".

`enterTrayMode` now calls `supervisor.detach()` as soon as the tray is confirmed
alive, before it blocks. From that point the tray owns the session and the exit
hook has nothing to kill; the control server keeps running, so the tray keeps its
command channel.

Measured on Windows against an install packed from this tree: with a tray session
serving `200 {"status":"ready","db":"connected"}`, killing only the launcher pid
leaves the gateway and the tray alive, `/health/ready` still answers 200 fifteen
seconds later, and a fresh `lianrouter status` adopts the survivor
(`LianRouter is running (pid …)`).

### Closing the console no longer stops a tray session

Choosing **Hide to Tray** left the console window on screen, and closing that
window killed the gateway. The two halves have different causes and only one of
them was what the old code assumed.

**Lifecycle.** The gateway child, the tray host, and a resurrected launcher are
now spawned with `detached: true`, which Windows receives as `DETACHED_PROCESS`.
Measured: a plain child inherits the parent's console handle and shares its
process list; a detached child reports `GetConsoleWindow() == NULL` and an empty
console process list, so it has no console to receive `CTRL_CLOSE_EVENT` from and
cannot be killed by the operator closing the window. `detached` changes only the
console attachment — the supervisor still holds the handle — and
`Supervisor.detach()` / `child.unref()` remain the explicit release.

**Hiding.** `hideConsoleWindow()` now calls `GetConsoleWindow`/`ShowWindow` over
`bun:ffi` inside the launcher instead of spawning a PowerShell helper. The helper
form is not inherently broken — measured, a helper that inherits stdio is attached
to the same console and gets the same handle, and the legacy command did hide the
window in that case — but it is broken by the spawn options the launcher used
(`stdin`/`stdout`/`stderr: "ignore"`), and it reported the helper's exit code
rather than the window's state. In-process removes both failure modes and the
PowerShell round-trip.

The return value is now the window's state read back with `IsWindowVisible`, not
`ShowWindow`'s return, which reports the *previous* visibility: a second call on
an already-hidden window returns `0` while having done the right thing.

**Limit.** Under Windows Terminal the handle is a `PseudoConsoleWindow` owned by
the attaching client and already invisible, so hiding it cannot close the tab the
operator sees. `FreeConsole` measured as the only call that actually tears that
console down. The tray session survives regardless, because detachment is what
protects it.

Verified on Windows: a plain child reports the parent's console handle while the
same child spawned detached reports `NULL`, which is the property that decides
whether a console close can reach it; and `hideConsoleWindow()` hides a visible
console window and reports `true`. `taskkill /T` does still reach a detached
child, because process-tree termination follows parent pids rather than console
attachment — that is a different mechanism and this change does not claim to
survive it. `bun test cli/test` → 327 pass, 0 fail; both typechecks clean.

### `lianrouter init` now produces an install that starts

A clean install printed a config error on the first run and told the operator to
supply `DATABASE_URL` before anything would work. That is one setup step too
many, and the one step a newcomer is least equipped to perform: the launcher
already ships the server binaries, so it can own the database the same way it
owns the gateway.

`DATABASE_MODE=embedded` makes the launcher initialise a PostgreSQL cluster under
`<installRoot>/pgdata` on port 55433, start it, and pass the gateway a
`DATABASE_URL` pointing at it. The gateway is unchanged: `DATABASE_URL` remains
the only persistence source in `src/`, and nothing inside it learns a second one.
The cluster is a child of the launcher, so `lianrouter tray` and an interactive
run both keep it alive for as long as they run, and `SIGINT` unwinds the gateway
first and the postmaster second.

`REDIS_MODE=embedded` is now what `init` writes too, so the pair needs no
external service at all. `--background` is refused under `DATABASE_MODE=embedded`
with an explanation instead of a silent failure: that flag unrefs the gateway and
returns, which would take the database with it and leave a gateway that cannot
reach its own URL. `lianrouter tray` is the shape that works, and the message
says so.

`embedded-postgres` is now a dependency of the published launcher package. Its
platform binaries resolve at runtime through the package's own `import()`, so
`scripts/build-cli.ts` marks both it and `@embedded-postgres/*` external: bundling
them would inline 100 MB or fail on every platform but the build host.

Verified end to end on a clean install root: `lianrouter init` writes the config,
`lianrouter tray` starts the cluster and the gateway, and `/health/ready` answers
`{"status":"ready","db":"connected"}` with Docker stopped and no PostgreSQL
service installed.

### The root document no longer advertises a landing page

`/` mounted the public landing app, so a console-only install opened on marketing
copy and needed a second click to reach the thing it actually serves. The
distribution is console-only: `main.tsx` now redirects `/` and `/index.html` to
`/console/` and mounts the console, status, or share app for every other path. The
route in `/console/` is the only place that knows whether the console wants a
password alone, a username, or the first-boot wizard — the root document should
not guess on its behalf.

The landing app's modules still exist under `dashboard/src/apps/landing/` but
nothing imports them, so they no longer reach the bundle.

### `lianrouter tray` worked under Bun and crashed under Node

`cli/src/paths.ts` and `cli/tray/host.ts` resolved their own directory through
`import.meta.dir`, which is a Bun extension: under Node it evaluates to
`undefined`, so the first `join()` that consumed it threw
`The "paths[0]" argument must be of type string. Received undefined`. The launcher
is installed through npm and runs on whichever runtime the shim finds, which on a
machine without Bun is Node — the one place the tray has to work.

Both modules now derive their directory from
`dirname(fileURLToPath(import.meta.url))`, which is portable across both runtimes
and does not need the Node 20.11 floor that `import.meta.dirname` requires. The
tray still requires Bun at runtime because it drives `Shell_NotifyIconW` through
`bun:ffi`; only the resolution that preceded it was runtime-specific.

### The local stack runs with no Docker and no Redis server

Running this on a laptop meant arranging two external services before the
gateway would boot: PostgreSQL, which the README described as external in every
mode, and Redis, which `REDIS_MODE=normal` requires. `bun run dev:local` now
starts neither dependency as an external process.

`scripts/ops-local-stack.ts` owns a real PostgreSQL cluster built from the
platform's own server binaries (`embedded-postgres`, data in `pgdata/`, port
55433 — deliberately not 5432 so a real server on the default port is never
shadowed, and deliberately not 55432 because the project's Compose helper already
binds that one), then spawns the backend and the dashboard with `DATABASE_URL` and
`REDIS_MODE=embedded` in their environment. The cluster is a child of that
process, so one Ctrl-C unwinds the children and then the postmaster. `bun run
db:local` starts only the cluster and prints the URL for a separately started
backend.

`REDIS_MODE=embedded` is new rather than a reuse of `single_instance_local`,
because the two answer different questions. `single_instance_local` has no
Redis client at all, so the console — whose OAuth-flow state and quota cache are
Redis-backed — is not mounted. `embedded` supplies `ioredis-mock` as a real
`RedisClient`: it implements the command surface including Lua `EVAL`, which is
what every atomic decision here runs on (admission compare-and-increment, the
IP-abuse sliding window, model-strike graduation, pool in-flight accounting,
scripted release). `getRedis()` remains the single factory and resolves the mode
there, so no consumer branches on it. The trade is stated in the code and the
README: the client is single-process, so its state does not survive a restart and
cannot coordinate a second gateway process.

`test/persistence/embedded-redis.test.ts` drives the production
`RedisAdmissionCounterStore`, `RedisIpAbuseStore`, `RedisModelAbuseStore`, and
`NetworkPoolSelector` against the embedded client — not copies of their scripts —
so a gap in the mock fails a test instead of a request. Verified end to end with
Docker stopped: `/health/ready` returns `ready` with `db: connected`,
`lianrouter_redis_up` reads 1, `/console/api/*` is mounted (401, not 404), and
`bun run doctor` reports all systems operational.

`ops-setup` and `ops-doctor` learned the mode: neither requires `REDIS_URL`
outside `normal`, and the doctor now reads exported variables ahead of `.env`,
which is the precedence `readEnvFile` documents and the gateway follows — the
inverted merge made `REDIS_MODE=embedded bun run doctor` probe a server the
operator had just switched off.

### A failed setup probe no longer renders a login form

`GET /auth/first-boot` is the only thing that knows whether the console wants a
password alone or a username too. When it failed — a stopped database is enough,
the gateway still answers `/health` with 200 — the probe fell through to the
default and the screen drew the username form. The console was in password-gate
mode, so the server rejected a username it never asked for, and the operator read
that as a wrong credential while the real cause was an unreachable database.

The screen now has three states, and the third one is the fix: `checking`,
`form`, and `unavailable`. A rejected probe is never silently a known shape; it
renders the console as unavailable, carries the transport's own message, and
offers a retry. The state machine lives in `dashboard/src/routes/login-state.ts`
so the decision is testable without a DOM, and the login body is built from the
same state — password-gate mode sends the password alone, because sending a
username implies the screen asked for one.

### The launcher hides the console only once the tray proves it survived

`startTray` reports a *spawn*, not a running host. The host can exit a moment
later — a dead or unreadable handshake, a pid file naming a live rival, a failed
pump — and the launcher hid the console the instant the spawn came back. The
operator then saw a window that vanished with no icon to bring it back, which is
indistinguishable from a crash.

`startTrayHost` now waits out a startup window through `traySurvivedStartup`
before hiding anything, and reports a tray that died in that window as the
failure it is, with the console left visible. The gate polls rather than
sleeping once, so a tray that dies fast is reported fast instead of after the
full window.

### Public model-status page over the shared (bansos) catalog

`/status` renders a service-health timeline for the models the shared links hand
out — sixty buckets over the last day, the model's cooling deadline, and its
success share. It reads `GET /status/models`, an unauthenticated aggregate over
telemetry plus each account's per-model cooldown state, so the page costs one
grouped query and no upstream calls.

Two decisions shape it. The scope is the share keys' model allowlists, not the
published catalog: a status page exists for visitors who hold a shared key, and
listing every private model id would both answer a question they did not ask and
publish the operator's routing choices. And a cooling model reports as failing
regardless of its recent traffic — the gateway has already stopped dialling it,
so "operational" would contradict the router.

A refusal is a state, not a number: a model with no traffic in the window draws
a flat grey timeline and drops its bucket array entirely, which took the payload
from 2.1 MB for 452 models to 9.6 KB for the two shared ones.

> All changes below are pre-release. LianRouter has not been tagged or
> released; this document reflects the current production codebase architecture and capabilities.

### ZCode models advertised 200k context and no image input

Both ZCode models rendered as `200k ctx · 64k out` with a text-only input, while the plan lane serves 1M
context / 128k output and the account page already showed `28.1K/1M`. The static rows declared no limits, and
the base catalog keys `glm-5.3` under `zai`, so the `zcode` lookup missed and every row inherited the shared
defaults. Declaring them on the row fixes the display and — more importantly — the request preparer's
eligibility check, which had been treating a 1M model as a 200k one. A live request carrying 259k prompt tokens
is accepted, which a 200k ceiling could not do.

Vision was wrong in the other direction once the row stopped saying "text only": sent one 512×512 image,
`glm-5.3-flash` described the shapes correctly while `glm-5.3` reported a blank page, so only the flash row
publishes image input. The base catalog agrees, and these rows never read it.

### ZCode quota reported a planless account whenever the vendor rate-limited a read

The plan a start-plan account holds now renders on the **Claim plan** card,
beside the campaign list. The card answers "what can I claim", and an empty
campaign list said nothing about the account: a login holding three live grants
rendered only "No claimable campaign", indistinguishable from one with nothing
attached. It reads the account quota route, which was already serving that data.

> **Koreksi.** An earlier revision of this note claimed the plan was added to
> each account row under Provider detail. That row was built and then removed at
> the operator's request — it made a dense row denser, and the claim card is
> where a plan is actually read. The account-row read is gone with it.

Three separate faults made a ZCode account with a live plan show as one with
none, and made the reason unreadable when it did show.

A `429` from either plan surface was reported as the account's quota. The
vendor answers a burst of reads with `429` and an empty body, and that refusal
became "No plan grants on this account" — a statement about the account that
the vendor never made. Both surfaces now go through one rate-limit retry, and a
refused read says it was refused. The dashboard copied the same confusion in
reverse: every collector error opens with "Quota endpoint rejected request", so
the generic `quota` match swallowed the `429` that followed it and told the
operator to wait for a reset window. Rate limits are now named before that
branch, and an account the vendor answered for with no grants renders as a
state ("no plan yet") rather than a red provider error.

An account holding two plans reported only the first name, so a referral grant
beside a start plan read as a single plan and half the grants had no visible
owner. The first fix joined the names, which replaced one wrong reading with
another: `"ZCode Start Plan + ZCode Referral Global"` is not a plan, it is two
plans rendered as one. Each window now carries its granting plan in `group` and
the account label names the plan with the most grants, so the claim card draws
one block per plan and the quota page draws a heading per plan when an account
holds more than one.

> **Koreksi.** The paragraph above previously read that "the name now joins
> every plan the account reports", presented as the fix. That was wrong: joining
> names is what made two plans look like one plan called "A + B". The per-plan
> split replaced it.

A plan whose every grant is spent is no longer presented as a held plan. The
vendor keeps reporting it, and the dashboard used to keep showing it as
capacity the account could draw. `isQuotaExhausted()` is now the single
predicate for the state, surfaced as `exhausted` on the quota view: the claim
card drops a spent grant block, and the quota list removes a spent account from
its default view while keeping it reachable through a new **Spent** filter.
The predicate treats a read error, an empty grant list, and any unknown
percentage as *not* spent — an unknown balance must never be hidden as if it
were used up.

The quota page also hid the accounts this affected. Its default "With quota"
filter dropped any entry with no windows, and a failed read has no windows, so
the accounts in the most trouble were the ones missing from the list.

### Claiming a captcha-gated campaign no longer dead-ends at "use the desktop app"

Clicking **Claim** on the ZCODE GLOBAL BUILD campaign answered "Captcha required —
claim this campaign in the ZCode desktop app." That message was wrong twice over:
the campaign is claimable from here, and the desktop app is not even the thing
that solves the challenge.

The vendor gates the claim with an Aliyun captcha (`code 3007`). What the desktop
app does is read `client/configs`, render the vendor's own widget with the
`captcha` object from that payload, and send the solved token back as
`x-aliyun-captcha-verify-param` alongside `x-aliyun-captcha-verify-region`. None
of that needs a webview the dashboard lacks — it needs the config and the header
pair, and both are implemented now.

`fetchZcodeClaimVerificationConfig()` reads the live config
(`enabled, prefix: no8xfe, region: sgp, sceneId: 11xygtvd, skip_model_request`),
served to the browser through `GET /accounts/:id/claims/verification`. The claim
card opens `ClaimCaptchaDialog` only after the vendor actually answers `3007`, so
an account that can claim directly never pays for the extra read. The solved
token travels on the claim request and the claim completes in place.

The widget loaded but reported its own "Network Err. Please refresh" panel, and
"Verify and claim" did nothing. That pause was two faults stacked: the widget's
remote subresources were refused by the dashboard policy, and the page holding
the bootstrap had been placed in `dashboard/public/`, which Vite ships
byte-for-byte — so the browser received raw TypeScript where HTML was expected.

The fix is structural rather than another policy widening. The challenge now runs
in its own document, `claim-captcha.html`, built as a second Vite entry and served
with its own `claimCaptchaContentSecurityPolicy()`; the dashboard policy keeps its
strict `script-src` and gains only `frame-src 'self'`. The page holds no
credential and makes no console calls: it returns the solved token to its opener
through `postMessage` (origin-checked on both ends) and the dashboard posts the
claim.

The page's allowlist came from measuring the deployed page in a real headless
Chromium, not from reading the SDK. Hosts observed: `o.alicdn.com` boots the
script, `g.alicdn.com` and `x.alicdn.com` serve its dynamic JS, CSS and fonts, and
this account's challenge host is `no8xfe.captcha-open-southeast.aliyuncs.com`
with `upload.` and `cloudauth-device-dualstack.` siblings. The service family is
templated, so it is matched as `https://*.aliyuncs.com`; listing regions by hand
would break when the vendor adds one. The same probe after those entries reported
no CSP failures and a rendered challenge frame.

> **Koreksi.** Earlier revisions of this entry described widening the *dashboard*
> policy to admit the widget. That worked as far as loading the script and then
> stalled: the widget's own subresources were still refused, which it reports as
> a network error. Scoping the policy to a dedicated page is the fix; the
> dashboard no longer carries any vendor origin.

The widget then reported its own "Network Err. Please refresh" panel. That is the
captcha service call, refused under the same policy: allowing only the script
CDN let the widget load and then fail at the challenge. The service hosts are
region-templated (`*.aliyuncs.com`), and enumerating them would break whenever
the vendor adds a region, so that one wildcard is allowed — scoped to a single
registered domain, not the open web.

A vendor throttle is now its own answer. Repeated claims answer a bare `HTTP 429`
from `billing/claim`, and the dashboard read that as "Claim rejected", which says
the campaign is gone when only the rate window expired. It maps to
`claim_rate_limited` with a "still live, retry shortly" message, and the route
answers 429 rather than 502 so the client can tell timing apart from failure.

The widget appeared but immediately reported "Could not load the captcha SDK".
The script itself was served fine — the dashboard's CSP was blocking it, since
`script-src 'self'` allows only bundled modules. `o.alicdn.com` is now a named
allowlist entry covering `script-src`, `img-src`, `connect-src` and `frame-src`,
which is the minimum surface the widget needs to load, draw and post its token.
The allowlist stays named rather than widening to `https:`: a wildcard would let
any injected string reach any origin.

The SDK wiring was wrong too, and it would have failed the same way: the script
publishes a global `initAliyunCaptcha(options)` callback with the scene id in
`SceneId` and `region`/`prefix` on `window.AliyunCaptchaConfig`, not an object
with an `init()` method. Reading `AliLogin.init` reported a load failure against
a script that had downloaded correctly, so the dialog now names the origin in its
error instead of blaming the network.

Two states stay distinct. A missing `captcha` object is `enabled: false`, not an
enabled gate — rendering a widget for a challenge nobody asked for would fail
confusingly. And the verify headers are omitted rather than sent empty, because
the gateway rejects an empty value as a malformed challenge instead of reading it
as "no challenge supplied"; a bare claim must stay bare.

### A campaign the desktop app showed was invisible because of the claimed client version

The desktop client showed a "ZCODE GLOBAL BUILD — 300,000,000 tokens" claim
card for an account whose Claim plan section reported "No claimable campaign".
Two campaign surfaces were measured directly against that account across every
input that could plausibly gate them: `app_version`, `platform` for
windows/darwin/linux on x64 and arm64 plus `web`, a freshly generated
`x-device-mid`, the stored synthetic one, no device id at all, and `zh-CN` with
the full control identity headers.

The first sweep covered 3.16.3 and then 3.17.0, 3.18.0 upward, and every one of
those answered `billing/preview` with no `data` key and `marketing/touch` with
`deliveries: []`. The conclusion drawn from that — the vendor simply does not
send this account a campaign — was wrong, and it shipped. The sweep had skipped
3.17.1 and 3.17.2, which is precisely where the gate sits: re-measured with
3.17.2, the same account's `marketing/touch` returned a live delivery
(`zcode-v3-start-plan-1109`, "ZCODE GLOBAL BUILD", a 300,000,000-token grant),
while 3.16.3 returned an empty list. The lane had been pinning 3.16.3.

> **Koreksi.** This entry previously recorded the empty `deliveries` list as
> settled evidence that no campaign existed for the account. That was a false
> conclusion from an incomplete sweep, and it was corrected by testing the
> version the sweep skipped.

The fix separates two identities that had been one constant.
`ZCODE_APP_VERSION` stays at the captured 3.16.3 because the inference lane is
version-locked to the system prompt captured from that client — raising it
without re-capturing the prompt would be refused with `3012`.
`ZCODE_CAMPAIGN_APP_VERSION` is new, set to 3.17.2, and is what `billing/balance`,
`billing/preview`, `marketing/touch` and the claim call now present. The claim
test pins the wire value as a literal rather than comparing the constant to
itself, so lowering it fails the suite instead of silently emptying the section.

### A granted campaign read as a broken quota bar until its unlock time

A claimed GLOBAL BUILD campaign (300,000,000 units, plan `active`) rendered in
Quota Management as an empty bar under `limit 300,000,000`, and in the claim card
as a grant with no numbers. Both read as a failed read. The vendor's own app
shows the same grant as **Pending Today 22:00**.

The cause is a field we were dropping: the entitlement carries `effective_at`,
and until that instant the grant may not be spent — which is also why
`balances[]` is empty and why an inference call answers `1005 exceed quota limit`
in the meantime. The read now projects it as `availableAt`, and both surfaces say
`Pending <day> <time> · in <distance>` instead of drawing a percentage the vendor
never sent. Once the instant passes, the label disappears on its own and the
normal balance renders.

The distinction matters because the two wrong readings lead to opposite actions: "no
quota" says re-claim or re-login, "spendable" says the gateway is broken, and
neither was true.

### ZCode answered an empty completion instead of naming the missing quota

A chat sent to `zcode/glm-5.3-flash` returned `HTTP 200` in about 0.3 s with
`content: null`, `usage: null` and `finish_reason: "stop"`, so the client sat
waiting for text that never came. Two faults sat behind that silence.

The vendor reports a spent balance as `HTTP 200 {"code":1005,"msg":"exceed quota
limit"}` — no `error` field and no completion shape, which is why the existing
envelope check skipped it. It then decoded as a normal completion with no
content. Any non-zero `code` in a shape-less envelope is now an upstream quota
error, answered `429` with the vendor's own message. Measured after the fix: four
consecutive requests returned `content: "OK"`, 1.3–4.4 s, with `usage` populated.

The second fault is the balance itself. A claimed GLOBAL BUILD grant (300 M
units, `status: active` in the plan definitions) is absent from `balances[]`
until it is first used, so the quota page draws that grant's bar with no number.
That is what a recorded claim looks like before any traffic, not a lost grant.

The claimed prompt-identity asset was also re-checked against the vendor rather
than assumed: the shipped three-block prompt answered `200` with text on the same
account, while the replacement asset from the reference project answered `405`.
The prompt in this repository is the working one; its version constant was left
alone.

### Qoder speaks the agent wire, with tools, per-model reasoning, quota and live catalog

The Qoder adapter sent a chat-shaped body to an endpoint that serves the CLI's
agent protocol. It reached the model, so a probe said "OK", but the parts that
make the endpoint worth routing through were missing: no agent prompt (so the
model answered that it had no tools and never emitted a `tool_call`), no
`business` envelope, no tool declarations, no reasoning switch, no session
reuse. Three live captures located the cause and the fix:

- **Body shape.** The endpoint is `agent_chat_generation`, the CLI's own agent
  request. The adapter now sends what the CLI sends — leading agent prompt,
  `business` envelope, `model_config` capability flags, OpenAI-shaped tool
  declarations, generation controls under `parameters` — and the caller's own
  system text rides after the agent prompt instead of replacing it.
- **Key order.** The gateway fingerprints the serialized body. The same fields
  in a different order are answered by holding the request in the model queue
  (`10605`) instead of serving it, which looks exactly like a provider outage;
  with the native order restored, the same account answered in ~1s. The order
  is pinned by a test.
- **Reasoning is per model.** Each catalog row publishes its own accepted
  ladder (`qmodel_38max`: `low`/`medium`/`xhigh`; `dmodel`: `high`/`max`;
  `auto`/`efficient`/`mmodel`: none) and only some rows can switch thinking
  off. A requested tier is clamped into the model's own ladder, and the
  switches are sent only when the caller named an effort.

A `10605` envelope is model backpressure, and three fixes follow from that.
The adapter now waits out the delay the envelope names and resends with the
same `request_set_id` and a fresh `request_id` — the official client's own
recovery — because a single-PAT deployment has no sibling account to rotate to;
when the bounded wait runs out the error reports how many attempts were made
and for how long. The failure stays provider-scoped, so the account is retried
rather than parked as a bad credential. And the device identity sent with the
PAT is now derived from the PAT instead of being random per process: Qoder binds
a credential to the machine that first exchanged it and throttles on device
count, so a gateway restart used to make a healthy PAT look shared and every
model answered `10605` with `subCode: RESOURCE_LIMIT` while the quota endpoint
stayed healthy.

Tool-call streaming repeats the call id and name on every fragment. Qoder names
a call only on its first delta, and treating the continuations as new calls
delivered `{"id":"","name":""}` to the client — a tool call nobody could
execute.

Images now reach the model. An image turn mirrors the same part array into
`content` and `contents`; the upstream reads `contents` when a turn carries an
image, so the previous text-only mirror made every vision request answer that no
image was attached — with a live `200` and a plausible-sounding refusal hiding
the loss.

Two Qoder surfaces the console previously could not reach are wired: the
account's plan and credit balance (`openapi.qoder.sh`, authenticated with a
job token minted from the PAT) appear on the quota page, and model sync reads
the live `chat` catalog through the same signed GET the CLI issues, so a new
or retired tier key lands without a release. The static catalog now matches the
live one exactly: it gained `fast`, `smodel`, `cmodel`, `qmodel_38max`,
`qfmodel`, `gmodel` and `gfmodel`, and dropped `performance`, `lite`, `qmodel`,
`qmodel_latest`, `qmodel_preview` and `gm51model`, which the upstream no longer
publishes. The bundled seed deletes those stale rows on boot, so the model list
cannot keep offering a key that answers nothing. `qfmodel` is carried at the
zero price the catalog reports for it (`is_free`) instead of inheriting the
base catalog's rate for the underlying model, which would have billed a free
tier.

### ZCode joins as a plan-lane provider, with a grant readout

ZCode's desktop client does not call the paid Z.AI API. It calls a plan lane
authenticated by the JWT its own login mints, metered against the grants the
account already holds. That lane is now a bundled provider (`zcode`) rather than
a second copy of `zai`: `zai` stays the per-token API, `zcode` is the plan lane,
and an account can hold both.

Three of that lane's properties are wire contracts, and the adapter treats them
as such:

- **The `system` field is a gate, not prose.** Exactly three blocks are
  required — the CLI prefix verbatim, the canonical stable text byte-exact
  (leading newline included), then the caller's own prompt — or the gateway
  answers `405 {"code":3012}` regardless of headers or credential. The captured
  text ships in `zcode/identity.ts`; `buildZcodeSystem()` is its only builder and
  `prePayload` replaces the encoder's `system` array wholesale, after the
  Messages encoder has hoisted `system`/`developer` turns out of `messages[]`.
  A caller's words therefore cannot land in blocks 1 or 2.
- **Signing headers must be absent.** `x-client-sig` / `x-client-pow` /
  `x-app-id` authenticate but route the request onto the paid lane, which
  answers `429 {"code":1113}` even with a full plan balance.
- **The identity asset is client-version-tied.** `ZCODE_APP_VERSION` and the
  captured blocks move together; a desktop update that starts answering 3012
  means re-capture and bump both.

`zcode/zcode-quota.ts` reads grants instead of one percentage. `billing/balance`
answers plan definitions *and* usage and requires a UUID `x-device-mid`;
`billing/current` carries definitions only and must be sent with bare auth
because the control headers empty its payload. `zcodeDeviceId()` derives that
UUID from the credential, so a restart does not present itself as a new device —
the same determinism `qoderMachineIdFromPat` established. Each entitlement
renders its own window, and an entitlement that is defined but unused still
renders its grant.

`ApiKeyProviderSpec` gained `streaming_usage_mode`: the shared factory injects
an OpenAI-shaped `stream_options` into every streamed body unless told
otherwise, which an Anthropic wire rejects. `zcode` opts out.

### ZCODE gains OAuth login, a claim section, and the duplicate-account fix

The plan lane had no way in from the console: its credential is a plan JWT minted by a device flow,
and the provider row only accepted a pasted one. `zcode/zcode-oauth.ts` implements that flow — JSON
init authenticated by a random bearer, a `GET` poll carrying the flow id in the path with the
server's `poll_token` as the bearer, and `ready` returning the plan JWT plus the vendor OAuth pair —
and the provider detail page now offers **Login with device code** for it.

Two defects surfaced while wiring it:

- **A device-only client advertised a browser flow.** `oauthFlows.browser` was computed by probing
  for `buildAuthorizeUrl`/`exchangeCode` on the client, but every client extending the shared
  `OAuthClient` base carries both on its prototype and throws at call time. Every device-only
  provider (Kimi, Grok, Muse, ZCODE) therefore showed a **Login with browser** button that failed on
  click. The computed flag now honours the client's declared `supportsBrowserCode`.
- **A second OAuth login was refused as a duplicate.** The account identity index is
  `(provider, tenant, credential_fingerprint)`, and the fingerprint was `hash(refresh)`. A flow that
  returns no refresh token stored the same empty envelope for every account, so the second login
  collided with the first and the operator could never add the account they had just authorized.
  `oauthAccountFingerprint()` now falls back to the provider-scoped account label and then to the
  access credential.

The provider detail page gains a **Claim plan** section between Accounts and Models. It picks the
account first (campaigns are per account), lists the union of `billing/preview` and the
`claim_zcode_plan` buttons in `marketing/touch` deliveries, and claims one plan id. The claim is
captcha-gated upstream — `code 3007`, verified live — which the route reports as
`409 claim_captcha_required` rather than a generic failure, because the campaign is real, the
credential works, and finishing it needs the desktop app. A claimed campaign invalidates the quota
cache so the new grant appears in Quota Management.

### DeepSeek V4.1 Flash on WorkBuddy is declared vision-capable

The WorkBuddy catalog marked `deepseek-v4.1-flash` as text-only input, so the
playground refused image attachments for a model whose upstream reads them
fine. A live request with a synthetic image (red circle, blue rectangle, text
`LIAN-42`) returned the exact text and both shapes; a second image
(`ORBIT-7`, green circle, purple rectangle) confirmed it after the metadata
change. The catalog row now declares `vision: true`, and the bundled seed
updates the persisted `modalities.input` to `["text","image"]` on boot.

### Quota Management has a provider-labelled check-in button

The Quota cards carried one icon that ran the whole growth pass (check-in plus
activity report), so an operator who only wanted today's credit had no direct
action, and the card did not say which CodeBuddy billing facade it was talking
to — `cb` (intl, IDE identity, `www.codebuddy.ai`) and `cbcn` (CN, CLI
identity, `copilot.tencent.com`) look identical at a glance.

The toolbar's **Check in all (N)** action runs `/accounts/:id/checkin` for
every account matching the current filters — four in flight, capped at 50
matching accounts — and reports claimed / already-claimed / other / failed
counts, so a filtered CodeBuddy CN set can be claimed in one click without
turning a wide filter into thousands of upstream calls. Each card carries a
provider-id badge (CodeBuddy vs CodeBuddy CN vs WorkBuddy) so the two billing
facades stay distinguishable, and the combined growth-pass icon remains for
callers that want the activity report too. A first cut added a labelled
**Check in** pill per card; it was removed because the toolbar action covers
the same task with less clutter.

### A duplicate CodeBuddy CN check-in is a success, not an error

The manual check-in button posts the claim even when today is already claimed,
because the upstream is the authority on idempotency. CodeBuddy CN answers that
duplicate claim as HTTP 400 with `{"code":10001,"msg":"今天已签到…"}`. The
handler judged the HTTP status before reading the envelope, so the operator saw
"Daily check-in API error (400)" for a day that had already been credited —
while the same account's status endpoint plainly reported `today_checked_in:
true` and a 12-day streak.

The claim path now parses the body first and treats both `1001` (intl /
WorkBuddy) and `10001` (CN) as `already_claimed`, keeping a non-JSON or
business-code-free rejection as a real error. The status probe is unchanged.

### Model Lab gains the generation tools, with provider and model picked separately

The generation surface lived only on its own page, and its picker was a single
flat model list: two providers exposing the same model id read as one row.

Model Lab's composer now carries a **Generate** button that opens the same
generation panel the Generation page uses — image/video tabs, prompt, options,
task polling, and the media proxy. The picker is two explicit choices
(provider, then model), and the catalog is grouped by provider in one place
(`lib/generation-catalog.ts`) so a provider that happens to share a model id
with another is never merged into it. Every enabled provider/model whose
catalog declares image or video output appears; a text-only model is still not
offered because the upstream would reject the job.

### Image and video generation have their own console surface

The gateway could store model modalities but never asked what a model
generates: discovery recorded every discovered entry as text output, and the
console had no way to run an image or video backend even when one was
registered. Model Lab's subtitle claimed image generation it could not do.

Discovery now records the upstream's own `kind` (`image`/`video`) or
`output_modalities` array into `modalities.output`. A new **Generation** page
and `console/generation` domain list models whose output is image or video,
submit through the OpenAI-style `/images/generations` (always `async`) and
`/videos` contracts using the provider's configured account and network-pool
egress, poll the provider's task until it settles, and stream results back
through a bounded media proxy. Operators see image grids and a video player;
external/signed media URLs pass through untouched.

### CodeBuddy CN stops discarding long system prompts

The CN adapter replaced any system turn longer than 2 KB with a neutral
one-liner. That rule was meant to strip another vendor's CLI identity before
the Tencent channel sees it, but length is not identity: a saved prompt
injection and a client's own long system prompt were silently thrown away
before the upstream ever received them, so the model answered without the
operator's instructions.

The neutralizer now keys only on the identity it was written to catch (Claude
Code, Cursor, Windsurf, Cline, Aider, Continue, Copilot, Cody, and the other
known agent-prompt markers). Operator and client system content of any length
reaches the upstream unchanged; a foreign agent prompt in the same request is
still neutralized.

### A refused proxy tunnel fails over instead of failing the request

Every outbound request through a network pool assumes the exit can open a
CONNECT tunnel to the provider's host. Some exits cannot: the proxy accepts the
TCP connection and answers the handshake with `504` for one host while other
hosts work fine. The dispatch loop only retried the same candidate for an
egress-keyed `429`, so a single such exit ended the request — and a model probe
burned one entire account attempt per bad exit, then reported the proxy's
refusal as the model's outcome (`Proxy CONNECT failed: 504 Gateway Timeout`)
even though no upstream had seen the request.

A refused handshake is now an egress fault everywhere it is observed. The
dispatch loop retries the same candidate on another exit, bounded to the same
two extra tries an egress-keyed `429` already allowed. A probe retries the same
account on a fresh exit with the same bound, and reports the failed
`(pool, provider)` pair through an injected `coolPool` port that the console
wires to `flagPoolCooldown` — the existing five-minute cooldown, so the
selector stops offering that exit for that provider while the account's health
stays untouched. A candidate bound to a single pool still fails closed rather
than silently leaving through another egress.

### An injection can name the clients it must not touch

Saved injections applied to every request their scope matched. Two requests
that needed different treatment — an automated client on a fixed address, or a
share recipient testing the route — could only be separated by disabling the
persona entirely.

Every saved entry now has **Settings**: a list of client IPs and API keys it
skips. The lists are exclusions, not allowlists, so an entry with none behaves
exactly as before, and the check runs at dispatch against the authenticated
client address and key — before any failover candidate is attempted.

Addresses are stored in one canonical form (lowercase, IPv4-mapped `::ffff:`
prefix stripped), so the same client cannot be excluded under two spellings.
The saved row reports how many IPs and keys it skips, and the editor's dirty
state compares the lists as sets: reordering is not an edit.

A stored exclusion whose key row has since disappeared stays visible in the
dialog, so saving settings cannot silently drop it. Excluding a share template
covers the child keys it issued: the console lists the template row, but
requests authenticate as a child, so dispatch matches the parent id carried on
the resolved credential as well as the exact key.

### Model Lab can send as a different key

The playground always sent under the console-issued gateway key. The key panel
existed, but only a failed send surfaced it — an operator who wanted to test a
share recipient's route had to break the default key first, and had no way back
to it afterwards.

The composer now carries a key pill beside the model: it names the credential
the next send will use (`Gateway key`, or the prefix of a key you supplied) and
opens the panel directly. Paste a share child key (`rk_…`) there to run the
exact policy, allowlist, quota, and revocation that recipient gets; the pill
turns into that prefix so the transcript is never ambiguous about who paid for
the turn.

The panel also gained **Use gateway key**, which asks the console for the
default credential *before* discarding the pasted one. A revoked default row
fails issuance, and clearing first would have stranded the operator with
neither key.

### A recipient's prompt history is visible where the recipient is inspected

The share recipient view listed aggregate usage and bare request metadata, and
said so — "no captured payloads". The one question an operator actually has
about a shared key is what it is being used for, and the answer already existed
in the capture store the tenant opts into; nothing read it.

Each recipient's expanded panel now shows the prompt on the request it belongs
to: every **Recent requests** row carries the latest user prompt captured for
that request, under the token counters. One request, one row — a second list of
the same requests was pure duplication. Only text parts count. An image, audio,
file, or tool-result part carries no prompt, and a tool result must never be
shown as something the recipient typed. Earlier turns are conversation context,
not the message that produced the row, so the last user turn is the one
rendered.

It is a read over bounded payload capture, not a new store: with capture off
there is nothing to attach, so the section subtitle says exactly that and points
at Settings → Privacy instead of leaving a silent gap that reads like "this
recipient sent nothing". `promptCaptureEnabled` on the activity response is what
lets the view distinguish the two states.

Text is redacted by the capture path before it is ever written, capped at
4 000 characters per prompt (reported as truncated), and disappears with the
payload retention window. Raw bodies and credentials still never cross the
share boundary — the prompt is the only payload-derived field. It rides on an
owner-only response type rather than the shared detail shape, because the
public enrollment page returns that same detail to an unauthenticated caller:
prompt text on the base type would have leaked to it the moment the loader
changed.

Reading those references also stopped re-reading a whole frame file per frame:
`readPayloadFrames` groups by file, opens each once, and leaves a corrupt or
expired frame as `undefined` in its own slot so one dead capture cannot blank
the rest of the panel.

### The public root serves the landing page again

`GET /` rendered nothing of its own: `dashboard/src/main.tsx` redirected to
`/console/`, the console guard bounced to `/console/login?returnTo=%2F`, and a
signed-out visitor who then signed in was sent back to `/` — which redirected
into the console root a second time. The root now mounts the landing document,
so a visitor sees the product before a login form, and `/console/*` remains the
only authenticated surface. `resolveDashboardApp` again returns `landing` for
paths outside `/console` and `/share`; the restored `apps/landing` files are the
same document the console-only commit deleted, re-branded to `LianRouter`.

### Provider promotions show as a console badge

WorkBuddy's `deepseek-v4.1-flash` is free from Sep 11 to Oct 31 (2026), and the
provider card now carries a **Free now · until Oct 31** badge. The window lives
in `PROVIDER_PROMOTIONS` with an inclusive start/end date, so the badge
disappears by itself once the promotion ends instead of going stale. The
provider serves this metadata only inside its authenticated product config
(public `/v3/config` returns `models: null`), so it is declared in the provider
layer rather than fetched at request time.

### Several named prompt injections per model, one active

A model can now keep more than one named persona. Saving a custom injection with
a name that already exists for the same model is refused with "that name is
already used for this model", so two personas never silently overwrite each
other. Each save becomes the active entry (its siblings are deactivated), the
saved list marks the active one, and a **Use** action switches between them.
The **Custom** preset also gains a **Saved injections** dropdown that loads any
stored persona into the editor. `prompt_injections` keeps one active row per
tenant/scope/target via a partial unique index (migration `0022` for live
databases, folded into the baseline).

### Custom prompt injections save with a name and a model

Saving a **Custom** persona now opens a dialog asking for its name and the model
it applies to; the entry is stored as a per-model injection with that name. A
new **Saved injections** submenu beside **Compose** lists every stored entry —
name, scope, model/key target, mode, preset, enabled state, and a text preview —
with Open and Delete actions. `prompt_injections` gains a `name` column
(migration `0021` for live databases, folded into the baseline for new ones).

### Prompt Injection gains live testing; the share page gets a clearer layout

The Prompt Injection page opens with a bordered header card, its model field is a
searchable dropdown fed by the tenant's provider catalog (aliases and combos
first, then `provider/model`, then bare ids), and a **Save & test** panel runs
one real `/v1/chat/completions` request with the selected model and API key —
after saving the current entry — so the operator sees the injected persona
answer instead of only inspecting the resolved stack. The panel carries the
persona preset selector. The sidebar's Automation item is gone; its route stays
reachable.

The public share page moved the generated-key block ("GENERATED ONCE · SAVE IT
NOW") and live statistics below the access policy, gave model access its own
bordered block that lists eight models with a **Show more** control, and shows
the OpenAI-compatible **Base URL** beside the key generation controls.

### Prompt Injection works per target, with assistant and uncensored presets

The console gained a **Prompt Injection** page in the sidebar's Control group.
One entry per target — global, per API key, per model — and each entry is either
a system prompt (prepend or append) or a scripted user/assistant conversation
inserted as fake history. The editor ships two persona presets the operator can
apply and edit: **Assistant** and **Uncensored**. Requests receive at most one
entry per scope, stacked global → key → model, matched by the model name the
client called (alias, combo, `provider/model`, or bare id). Injection happens on
the canonical request before any adapter encodes a wire, so it works for the
Chat, Messages and Responses wirings alike; it is idempotent on retries and
fails open — a storage fault or a broken entry never breaks a chat. Rows are
tenant-scoped in `prompt_injections`, with a three-second per-tenant snapshot on
the dispatch path invalidated by console writes.

### Browser Use is a bundled provider

`browseruse` joins the bundled catalog: one bearer token covers both dialects of
`https://api.browser-use.com` — the OpenAI chat wire on
`/api/v4/llm/v1/chat/completions` and the Anthropic Messages wire on
`/api/v4/llm/anthropic/v1/messages`. The catalog carries the five verified
models: `deepseek-v4.1-flash` on chat, and `claude-sonnet-5`, `claude-opus-5`,
`claude-fable-5`, `claude-opus-4-7` on Messages. The Messages wire stamps the
Claude Code CLI fingerprint (`claude-cli/...` plus `x-app: cli`) because the
gateway serves a synthetic run-exit stub to clients it does not recognise as
Claude Code. The console lists it as **Browser Use** with its own mark under
**API Key Providers**, and the landing catalog tail moves to 23 more bundled
integrations (41 total).

### An answer survives an upstream that mishandles its framing

Some gateways append the SSE terminator `data: [DONE]` to a plain JSON body, and
some label that JSON body `text/event-stream`. Both shapes used to lose a
complete answer: the first turned into a 502 "not valid JSON", the second was
read as an empty stream whenever the caller asked for JSON. Buffered upstream
bodies now pick their decoder from their own framing — live streams stay
unbuffered — and the terminator is stripped only when it ends the body, so a
JSON string that merely contains the marker is untouched. Applies to the Claude
Messages transport and to every OpenAI-compatible adapter (chat, responses,
embeddings), including BYOK providers. `src/protocol/PROTOCOL.md` records the
policy.

### The landing page drifts on a constellation instead of a glass cube

The hero's Three.js prism — three nested glass cubes with draggable orbits and
light beams — is gone, along with the WebGL engine the landing bundle pulled in
for it. The page now sits on one `position: fixed` canvas behind every section:
drifting particles joined into a constellation web, with a brighter spider web
of strands reaching toward the pointer while the mouse moves and fading when it
stops. The field reads the pointer on `window` (no pointer events of its own,
so links stay clickable), renders a single static frame under
`prefers-reduced-motion`, and repaints on resize instead of clearing. The
console's `OrbitObject` still uses Three.js; only the landing lost it.

### A manual proxy probe no longer disables the pool

Testing a pool from the console is a diagnostic. A 407 there now records `lastHealthCheckAt` and
`lastLatencyMs` only; it no longer flips the row to `disabled`. A proxy provider that has just added
an exit can answer 407 while that endpoint is still provisioning, and one such probe parked 46 of
100 freshly imported pools even though every one of them tunneled fine moments later. Real dispatch
traffic still disables a pool on 402/407, where the credential has demonstrably failed in production.

### The gateway serves `/v1/embeddings`

Embeddings is now a first-class surface and wire family, not a route that 404s. The OpenAI-shaped
request (`input` as one string or an ordered batch, plus `dimensions`, `encoding_format`, and
`user`) is parsed into the canonical request envelope, so embeddings share routing, aliases and
combos, admission, per-key budgets, account health, egress pools, and telemetry with every chat
surface. A new `embedding` canonical event carries one vector per input with the upstream index;
the surface collects the batch and emits `{object:"list", data[], model, usage}`, and streaming is
rejected because the upstream API has none.

The generic OpenAI-compatible adapter gained the `embeddings` wire; bundled OpenAI declares
`/v1/embeddings` and ships the three `text-embedding-*` rows, and a custom provider opts in by
declaring `embeddings` in its compatibility profile. Probes understand the wire too, so an
embeddings model can be validated from the console. `wire_family` and the telemetry surface enum
gain the value; the consolidated baseline carries it for new databases and
`manual/0019_add_embeddings_wire_family.sql` applies it to existing ones.

### Unexpected server exceptions return safe HTTP 500 responses

Unclassified exceptions now return `internal_error` with a generic message
instead of HTTP 400 `invalid_request` with internal exception text. Typed
gateway and framework HTTP errors retain their existing status and code.
Build verification also removes unreferenced quota-rotation declarations and
an unused test variable that prevented strict typechecking.

### The landing page shows how a request crosses the gateway

The landing page opens with `#how`: a rail of eight equal cells — client, the
six gateway stages, the provider account — carrying a packet that walks out
along it in 0.8 s hops and stops at the provider. The node it reaches lights
and pings, a readout under the rail narrates the current step, and three
provider accounts take one request each across a 24 s cycle so the rotation is
visible rather than implied. The packet never walks back: rewinding along the
rail reads as tape running backwards rather than as a request being served, so
it fades out at the end and the next cycle starts again at the client.

The motion is CSS only — no JavaScript, no new dependency. The packet and the
lit trail behind it share one keyframe because equal cells put cell *k* at *k*/7
of the track, and every "the packet got here" event is an `animation-delay` on
the same 8 s period rather than a bespoke keyframe, so the pings, the readout
and the packet cannot drift apart. The wire and the lit trail are the same
strip, so the bright stretch and the dark stretch read as one line. Below
900 px the cells stack and the same timetable drives a vertical rail with rows
pinned to a fixed height. With `prefers-reduced-motion` the section drops to a
static diagram with one resting readout line.

The Capabilities and Setup grids animate their card icons rather than washing
them with light: each icon redraws its strokes from nothing, holds, and lets
them run off the far end, sweeping the grid one card per 1.2 s. Both grids
share one keyframe and differ only in sweep length — six cards or four — with
the delay on the card as a custom property so the redraw and the icon's lift
stay on the same beat, and the reveal enters as a wave rather than all at once.

### Usage and Overview refresh on real activity

Usage and Overview no longer wait out a polling interval. `TelemetryBatchBuffer.drain` announces
a committed batch through `observability/usage-activity.ts`, `/live/usage/stream` delivers it to
each open console, and the pages invalidate the queries behind their numbers — so a request that
lands anywhere shows up without a manual refresh.

The stream carries no rows. It says *when* to re-read, and the existing queries remain the only
source of the numbers, so there is still one aggregation path and no second, divergent shape for
the same data. Refetching through `invalidateQueries` also preserves whatever the page already
filters by (period, dimension, status) without the stream knowing any of it.

The signal is published after the insert commits, never before: a signal sent ahead of the write
would hand the dashboard the pre-batch rows and the view would look frozen until the next flush.
Events are coalesced per tenant per batch, and the dashboard debounces refetches over a 1.5 s
window (`dashboard/src/lib/usage-live.ts`) — a busy gateway flushes every 500 ms, and one refetch
per flush would cost more than the freshness buys. A `tenantId: null` (global) write reaches every
tenant because it can move shared aggregates; one tenant's activity never reaches another.

A refetch covers three query prefixes, and all three matter. Overview renders its latency, error,
and memory figures from `system.health` — `system.usage` only backs its Refresh button — so
invalidating the usage aggregates alone leaves the numbers a visitor actually sees waiting on the
15 s poll. Usage reads `usageAnalytics.*`. Invalidating by prefix keeps each page's own period,
dimension, and status filters intact, because those live in the query key rather than in the
signal.

### CodeBuddy accounts can be imported from a JSONL export

`scripts/ops-import-codebuddy-oauth.mjs` imports CodeBuddy (intl, provider `cb`) OAuth accounts
from the one-record-per-line export the registration tool writes. It emits SQL for `psql`, like
`ops-import-grok-oauth.mjs`, and imports that file's crypto rather than copying it — a second copy
of the AES-256-GCM layout would drift, and a drifted copy writes rows the gateway cannot decrypt,
which only surfaces as a provider 401 at dispatch.

Two details are specific to this export. Expiry comes from the access token's own `exp` claim,
because the export carries no separate expiry field; `provider_oauth_states.expires_at` is the
access token's deadline, which is what the refresh service compares against. And the insert is
guarded on the account's email rather than the credential fingerprint: this export is typically a
re-registration of accounts the gateway already holds, so a fingerprint guard would insert a second
row for an email that already exists and leave both in rotation.

**Run it on the gateway host.** The script reads `LIANROUTER_ENCRYPTION_KEY` from the environment it
runs in, and ciphertext written under a different key than the gateway's is undecryptable — the
import looks successful and every account fails at dispatch. Generating the SQL on a workstation
whose `.env` differs from production's is the failure mode; running it on the host is the fix.

### An account can be pinned to direct egress

An account now chooses between three egress modes, not two. `provider_accounts.bypass_proxy` pins
one account to dial direct — never a pool — even when the provider's own routing sends unbound
accounts through the tenant's pool group. The per-account **Egress** picker in the provider page
offers all three: a specific pool, `Direct (no proxy)`, and the provider pool group.

The mode was previously unrepresentable. A null `network_pool_id` already meant "join the tenant
group", so once a tenant had imported any pool list there was no way to say "this one must leave
from the host address" — a provider that rejects the pool range, or a credential whose upstream
allowlist is the gateway IP. `provider_routing_settings.bypass_proxy` covers the provider-wide
default; this is its per-account override, which is why it carries the same name.

The two egress columns are mutually exclusive by CHECK, and a patch naming one mode clears the
other in the same write, so the picker's round trip cannot strand an account on the mode it just
left. A request asking for both is rejected as `invalid_request` rather than resolved arbitrarily.

Dispatch needs an explicit marker for this, not merely the absence of pool ids: `acquirePoolSlot`
inherits the pool group from a sibling candidate of the same provider and tenant when a candidate
carries none, so a direct account would otherwise egress through whichever pool a sibling happened
to hold. The candidate carries `network_pool_direct`, which refuses that inheritance.

The picker also fixes its own display: Radix's `Select.Value` treats `""` as "nothing selected" and
renders the placeholder, so the group mode used to show `Select…` instead of the mode actually in
effect. Both non-pool modes now use named sentinels.

### An account can pin its own proxy pool

`provider_accounts.network_pool_id` binds one account's egress to one pool. Egress identity is often
the whole reason an operator holds several accounts for one provider, so the binding is exclusive:
a bound account's route candidate carries that pool as its entire eligible set, and the tenant's
provider-wide pool group is not consulted for it — offering it would let dispatch pick an address
the upstream never saw that credential from.

When the bound pool cannot be honored (deleted, foreign to the tenant, or not `active`) the account
is marked unroutable instead of dialed direct, because the host address is exactly the one the
binding exists to hide. The router reports it as `accounts_unavailable`, which is retryable, so a
sibling account serves the request rather than the attempt escaping unproxied. An account with no
binding behaves exactly as before, and deleting a pool detaches its accounts (`set null`) instead of
deleting them.

The console refuses another tenant's pool before writing (`network_pool_not_found`), and the account
response returns the pool id rather than a label so a renamed pool cannot leave a stale name behind.

### A provider can carry its own system prompt

An operator can now set text on a provider that is prepended to every request
routed to it, as a canonical `system` part. `provider_routing_settings.system_prompt`
is the store; the provider page's Routing Strategy card is the editor.

It is per provider rather than global because the reason to add one is a
property of the upstream — it wants a nudge, a format reminder, or a routing
hint — and one global prompt would corrupt every model that did not expect it.
The text rides on the route candidate, so a failover attempt carries the text of
the provider it actually reaches rather than the one it started on, and a
provider that configured nothing carries no field at all.

It lives with the other per-provider routing settings rather than on the
`providers` catalog row because a built-in provider's row is seeded and owned by
the build — the console refuses to write it (`provider_is_builtin`), so a prompt
set there could never have been edited, and `grok`/`codex` are exactly the
providers that need a hint. A tenant row overrides the global row per field: a
tenant that changed only its routing strategy keeps inheriting the global prompt
instead of blanking it. Dispatch resolves the same chain, so the card and the
wire cannot disagree.

`system` rather than `instructions`: all four wire encoders emit `system`, while
`instructions` is Responses-only. The provider text is prepended and the
client's own system content follows, so neither overwrites the other.
`normalizeSystemPrompt` trims, caps at 8 000 characters, and maps an empty
string to NULL — a blank value must clear the column rather than persist as an
empty system message on every request.

### An imported OAuth account keeps its refresh token

A router export carries OAuth accounts as a single credential string, and the
importer stored exactly that in `provider_accounts`. OAuth needs two rows:
`provider_accounts` holds the access token, and `provider_oauth_states` holds the
refresh token and expiry. Without the second row an imported account works until
its access token expires and then dies permanently — `provider_oauth_states` is
where the refresh service reads from, so there was nothing to renew.

`grok` was also missing from the importer's OAuth provider set, so Grok Build
accounts — which are device-OAuth by definition — were labelled `api_key` and
rejected by the adapter with `grok requires an xAI OAuth device credential`
before any upstream call. The provider set now names `grok`.

Both defects are pre-existing and remain in `src/console/backup/nine-router.ts`;
the immediate fix ships as an operator script,
`scripts/ops-import-grok-oauth.mjs`, which reads the per-account JSON a
device-code client writes and emits SQL for `psql`. It writes both rows in one
statement, so an account can never exist without the refresh state that keeps it
alive, and it is guarded by `credential_fingerprint` so re-running it adds
nothing. The script reimplements the credential crypto instead of importing
`src/` because the gateway host has no Bun and no checkout; a contract test
asserts it stays byte-compatible with `src/security/crypto.ts`.

### Claude Code tool results reach Codex

When a Claude Code Messages session continued through Codex, the Messages
ledger placed each `tool_result` on a canonical user turn, but the Codex
Responses encoder emitted `function_call_output` only from tool-role turns.
The upstream received the `function_call` without its output and rejected the
next turn with HTTP 400. Codex now emits matched output items from either role,
preserving the original `call_id` and tool-result order.

### Pricing falls back to the model's own global rate

A reseller gateway that republishes a model without publishing its own rate was
recorded at `$0.00`, because pricing used the same fail-closed provider lookup as
metadata. That is right for limits — a wrong context window is harmful — but
wrong for cost: a paid model billed as free understates spend and hides it from
the operator. `costFor` now falls back to the rate the catalog records for the
model itself, whichever provider filed it, with the most frequently published
price winning and a tie resolving to the dearer rate so a free-tier row cannot
make a paid model look free. A dated snapshot also reaches the undated rate
(`claude-3-7-sonnet-20250219` → `claude-3-7-sonnet`), since a snapshot bills the
model it snapshots. Metadata stays provider-specific and fail-closed.
This took unpriced models across the bundled providers from 286 to 50; the 50
remaining are ids models.dev does not list at all (`qoder` internal codenames,
`cursor` `default`/`composer-*`, `perplexity-search`), which stay unknown and
count toward the console's `partial` flag.

### An unpriced turn is `null`, not a measured `$0.00`

`estimated_cost` was typed `number`, so "the catalog has no rate for this route"
collapsed into `0` — indistinguishable from a genuinely free turn. The console
already counted completed rows with no cost toward a `partial` flag, but no
writer could ever produce that null, so the flag was dead and every unpriced
route read as a measured zero. `estimated_cost` is now `number | null`, and the
dispatch estimate, the failover commit, Devin's usage builder, and
`repriceUsage` all leave it `null` when unpriced. The telemetry writer persists
NULL instead of `String(null)`, and the analytics summary reports `partial`
again.

### Usage cost now prices the input side

`calculateEstimatedCost` accepted an `inputTokens` field it never read, so the
input rate was applied only through `uncached_input_tokens` — which is
`"unavailable"` whenever the upstream reported no cache breakdown, the common
case. Every cache-less turn therefore priced its output alone: a million prompt
tokens on `gpt-4o` recorded $5 instead of $7.50. The uncached count now falls
back to `inputTokens` when the breakdown is absent, while a real cache
breakdown still bills cached and uncached at their own rates.

### Claude and Gemini models are priced again

The billing catalog resolves pricing through an exact `provider:model` key, and
two bundled providers filed under a different key than their runtime id. `claude`
(display name "Claude Code") declares the same `baseUrl` as `anthropic` —
`https://api.anthropic.com` — and `gemini` declares Google's own
`generativelanguage.googleapis.com`; both are the same upstream as their catalog
key, not look-alikes. Neither was mapped, so the exact lookup missed and the bare
fallback failed closed on disagreement: **15 of 16 Claude models and 5 of 6
Gemini models priced at zero**. Both are now mapped, with the reseller-style
gateways (`codex`, `grok`, `antigravity`, `cb`, `qoder`, `commandcode`,
`inferhub`, `tokenharbor`) still deliberately absent — a shared model id is not
proof of a shared price.

### Responses compaction records a real cost

The native Responses-compact route committed `estimatedUsage(...)` without
repricing it, so every compaction recorded `estimated_cost: 0`. It now runs the
estimate through `repriceUsage` against the routed model, like the other dispatch
paths, and the `TRANSPORT.md` note that claimed it "deliberately keeps the
estimate" is corrected.

### Abuse admission costs one Redis round trip per request

The per-IP abuse check read the ban, incremented the route window, and
incremented the identity-wide escalation counter as three separate Redis calls
(four once a ban fired). They are now one static Lua script over the three keys,
so an admitted request is a single round trip and a banned one still is. The ban
is read first and short-circuits without writing, so a banned identity cannot
extend its own counters. The two counters stay separate — admission per
`(identity, route)` for fairness, escalation per identity so rotating the path
cannot dodge the ban — and the ban marker carries its duration as its own TTL.

### A one-time (lifetime) token budget is no longer refunded on an unreported turn

A provider that omits its usage frame left the decoder normalizing an empty
payload into a record of zeros. That record is not `undefined`, so
`terminal.usage ?? estimatedUsage(...)` never fell through to the conservative
estimate — the turn reconciled to zero and refunded its whole reservation. A key
with a one-time token budget could therefore be replayed indefinitely: the
lifetime counter never grew. Decoders now hand the raw payload to
`usageFromProvider`, which returns `undefined` when nothing was reported (an
absent frame, `usage: {}`, or an all-zero shape — no real request has zero prompt
tokens), so absence stays absence to the dispatch fallback. The Messages and
Codex decoders already behaved this way; chat, responses, cloudflare, qoder,
perplexity, gemini, antigravity, and commandcode now match.

### `retry-after` reports the measured wait, not a fixed value

Three surfaces answered a rate-limit or lockout with a constant. The console
login route returned a hardcoded `3600` for every lockout, so a client whose
lock had seconds left was told to wait a full hour again;
`ConsoleLockoutService.remainingLockSeconds` now reports the real shrinking
remainder. The per-IP abuse middleware returned `3600` for every 429 — a
60-second window included — so the store now measures the remainder (a ban's
marker TTL via `PTTL`, or the age of the oldest attempt in a rate-limited
window) and carries it as `retryAfterMs`. The pool `at_capacity` 429 no longer
asserts a fabricated `1000ms`; it keeps the documented one-second floor every
evidence-free 429 already received.

### A gateway wiring defect reports `internal_error`, not `invalid_request`

Three provider-registry guards (adapter/registration id mismatch, non-normalized
registration id) threw `invalid_request` with a 500 status — a client-error code
paired with a server-error status, which told the caller to fix a request it
could not change. They now throw `internal_error` (500), the honest code for a
misconfiguration the client has no part in. `internal_error` is added to the
stable `GatewayErrorCode` union and the `TRANSPORT.md` table, and it is
deliberately not retryable: a byte-identical retry cannot fix wiring.

### Token-budget counters no longer leak in Redis

`admission:lifetime:*` is the only thing bounding a key's lifetime token total,
and two writes dropped that bound. The reserve script seeded a missing counter
with a plain `SET` and no TTL, and the reconcile script wrote every bucket with a
plain `SET`, which replaces the key and strips the expiry the reserve had just
armed. A counter with no expiry is never reclaimed, so the total leaked for the
life of the deployment; a *rejected* reserve leaked it too, because the seed runs
before the budget check that returns early. The seed now carries its TTL and
reconcile adjusts with `INCRBY`, which preserves it.

### Route and pool inflight slots share one crash-recovery TTL

Routing admission expired its per-account inflight key after a hardcoded 60
seconds, while the network-pool selector derived its own from the upstream
deadline plus the stream stall budget. A stream running longer than a minute
therefore lost its slot mid-flight and a second request could admit against the
freed slot, exceeding the configured ceiling. Both now use
`resolveInflightTtlSeconds()` — 600s at the defaults — so raising either timeout
keeps them in step.

### Telemetry retention prunes in bounded batches

The retention sweep deleted every aged `telemetry_events` row in one statement.
On a long-lived deployment that statement grows without limit, and once it
exceeds the pool's `statement_timeout` it is cancelled and the sweep never
converges, so retention silently stops working. Aged events are now removed in
bounded 5000-row batches that commit independently, mirroring the payload
sweeper, so progress survives a cancel or a restart.

### The flat model catalog reads the catalog once, not per provider

`listFlatModels` called `listModels` for every provider, and each call was two
queries, so the picker's cost grew with the bundled provider count. One grouped
read now serves the whole tenant: a tenant with 50 providers issues 2 queries
instead of 100, and the count is constant as providers are added.

### The cooldown sweep prunes model cooldowns in one statement

`sweepExpiredCooldowns` selected every account holding a cooldown and then
issued one `UPDATE` per row, all inside one transaction. It now recomputes the
pruned object in a single set-based `UPDATE`, so the sweep's cost no longer
grows with the number of throttled accounts and its locks are held for one
statement instead of many.

### The orphan `backup_status` table is gone

`backup_status` existed only in the baseline SQL: no Drizzle definition, no
reader, no writer, and absent from the backup feature's own table lists, so a
fresh install carried a table nothing could touch. It is removed from the
baseline and dropped from existing databases by
`drizzle/migrations/manual/0012_drop_backup_status_table.sql`, with a contract
test asserting the baseline cannot reintroduce it.

### Shared API-key templates enroll non-authenticating child keys

API keys can be personal or share templates. Templates store no authentication
hash or recoverable secret; public enrollment issues one child key per globally
unique canonical trusted client IP and reveals its secret once. Owners can
revoke children and view masked-IP, model, request, error, and token telemetry.
Recipients see the combined usage of every child issued by the same template on its public share page:
resolved model cards, durable request/token totals, a request-or-token seven-day
chart, most-used models, and recent activity whose client IP is always masked.
Revoking a template or converting it to personal mode revokes its children and
enrollment links. The landing page, console, and share enrollment now use one
dashboard index while share styling remains isolated.

### Provider accounts expose concurrency limits and usage

Operators can set a per-account in-flight ceiling that overrides tenant/provider
routing defaults, with an empty value inheriting the configured default. Account
rows also show UTC-today and durable lifetime request/token totals. Lifetime
totals are initialized from telemetry still retained at rollout and continue
after raw telemetry retention expires.

### Provider probes use an internal marker instead of a probe User-Agent

Provider dispatch probes carry `LianRouter-Probe` only in their internal
dispatch context and telemetry. A shared probe-fetch wrapper removes
`User-Agent` before upstream requests, including discovery, BYOK connection
tests, and API-key connectivity checks.

### Codex turn metadata has one serialized form

The request header and `client_metadata` body carry the same turn metadata.
Codex dispatch now builds that JSON once and reuses it at both wire locations;
the outbound request test pins their byte-for-byte equality.

### Backup routes no longer advertise a credential that cannot use them

`BACKUP_SCOPES` listed `providers:write` on the stated grounds that a tenant API
key could script a backup. It cannot: both actions re-authenticate by verifying
the operator's password against their session's user row, and a key carries no
session, so a key reaching the route failed one step later with "password is
incorrect" instead of at the scope check. The list now names only
`dashboard:write`, and tests pin that a `providers:write` key, a
`routing:invoke` key, and an unauthenticated request are each rejected before any
export runs.

### A pool with no cooling providers no longer fails its own overview

The Proxy page reported "Failed to load network pools". The read batches every
cooling provider into one `MGET`, and `MGET` with no keys is a Redis error — but
a healthy pool lists no cooldown members, so the empty call is the *common* case,
not an edge one. Every pool overview therefore failed with `ERR wrong number of
arguments for 'mget' command` whenever nothing was throttled. The empty case now
returns an empty list without the round trip, and the test double rejects a
zero-key `MGET` the way Redis does, so a double can no longer hide this.

### Catalog scopes no longer include `dashboard:write`

The catalog scope lists were `["dashboard:write", "providers:write"]`, which
made `dashboard:write` imply the ability to add an upstream or delete a model —
the exact thing the scope model says it must not, and reachable in practice
because a tenant API key may hold `dashboard:write`. The lists now hold only the
catalog scope, and the console session is granted the catalog scopes by name
(`consoleSessionScopes`) because the dashboard is the operator and must keep
working. A regular console user keeps its read-only ceiling. Covered by tests
over five principals, including that a `dashboard:write`-only key is rejected.

### A restore no longer deletes rows the payload never described

Restoring a payload that named a table and declared it empty emptied that table.
A config-only file carrying `provider_accounts: []` — a router export with no
connections, an export taken before any account existed — ran a table-wide
`DELETE` before inserting nothing, so an operator's accounts disappeared and the
dashboard showed "No accounts connected". The file's silence was being read as an
instruction to delete.

Two things were wrong, and both are fixed. The clear was **not scoped to the
restoring tenant**: `providers` and `models` hold the shared built-in catalog and
`provider_accounts` holds every tenant's accounts, so the delete reached far
outside the tenant that ran it. Ownership is now declared per table
(`ownershipOf`), and a restore clears only rows the restoring tenant owns; a
table with no declared owner throws rather than falling back to clearing it. And
the clear **ran for a table with zero rows in the payload**: an empty array
describes nothing, so it now clears nothing. A non-empty array still replaces the
tenant's rows, which is what "restore my configuration" means.

The regression test replays the exact payload shape against a real database and
asserts the tenant's accounts survive; it fails on the account count (1 → 0) with
the fix removed, reproducing the incident rather than a compile error.

### Backup and restore, and importing a router export

`GET /backup/export` writes the tenant's configuration and telemetry metadata as
plain JSON; `POST /backup/import` restores one, auto-detecting whether the file is
our own backup or a router export. Both re-authenticate the operator's console
password, because an export is every provider credential and API-key hash in the
clear and an import replaces it — a stolen session cookie must not be enough to
walk away with the secrets or overwrite them.

Two sections, and the split is the point: `config` (where traffic goes, with
which credential) and `telemetry` (per-request status, tokens, cost, latency).
`telemetry_payloads` — captured prompt/response bodies — is never exported and
never restorable, so a backup is not a substitute for a database dump. Config is
replaced (for the restoring tenant's rows only, and never for a table that mixes
in other tenants' rows or rows the payload omits); telemetry is merged, never
deleted, so re-importing the same file does not double-count history. Everything
runs in one transaction, and nothing is written until the whole payload
validates against the live schema.

The importer never guesses and never drops silently: a provider id with no
counterpart is skipped with a named reason rather than mapped onto something that
merely looks similar, and everything not imported is reported. Credentials are
re-encrypted with this instance's key.

Restored history is still subject to `LIANROUTER_TELEMETRY_RETENTION_DAYS`, so
rows older than the window are pruned on the next sweep; retention is a
deployment decision and is left alone, and the report says so rather than letting
a successful-looking restore quietly empty.

### Catalog writes over an API key, on their own scopes

`providers:read`/`providers:write` and `models:read`/`models:write` join the scope
union, so a key can register a BYOK upstream or add a model without a browser
session. They are deliberately separate from `dashboard:write`: a key minted to
read usage, or to change a display setting, must not thereby be able to add an
upstream or delete a model, because those writes change where traffic is sent and
which credentials are used. The console router resolves a bearer key through the
same authorization path `/v1` uses, so the catalog operations have one
implementation and two auth paths.

### Discovery stops inventing limits for providers models.dev files elsewhere

`/v1/models` reported `200000`/`64192` for 64 of the 80 models `opencodeft`
serves. The upstream states no limits at all — its `/zen/v1/models` response
carries only `id, object, created, owned_by` — so every entry fell through to
the offline models.dev snapshot, and that lookup missed: LianRouter calls the
provider `opencodeft`, while models.dev files those rows under `opencode`. The
exact lookup never matched, the bare fallback correctly refused to answer
(because many providers carry the same id and disagree), and the entry was
published with the fallback floors. A 1,000,000-token model was advertised as
200,000, which is the number a client uses to decide whether its request fits.

`MODELS_DEV_PROVIDER_IDS` now maps the ids that genuinely differ
(`opencodeft`/`opencodezen` → `opencode`, `opencodego` → `opencode-go`,
`ollamacloud` → `ollama-cloud`, `xiaomipg`/`xiaomitp` → their Xiaomi token-plan
rows). The lookup tries the id as given first and the mapped name second, so a
provider the catalog already carries under its own id still wins. Only ids
backed by the deployment's own upstream are mapped: a match resting on shared
model ids was rejected, because the same generic id appears under hundreds of
resellers and a guess would attribute a stranger's limits — the failure the
bare-id disagreement rule exists to prevent.

The snapshot itself was four days stale and had lost rows the catalog now needs,
so `scripts/ci-generate-models-dev-snapshot.ts` re-downloads models.dev and
rewrites it (2.0 MB, 8,126 rows across 223 providers, minified like before).
Precedence is unchanged and now documented: upstream first, then the catalog,
then the floors. models.dev remains authoritative for pricing — an upstream
`/models` response rarely states a price — with limits as a secondary source.

### Alias entries report the limits their target actually has

`/v1/models` described every alias with the same `200000` context and `64192`
output tokens, no matter what it routed to. The metadata lookup only read ids
shaped `provider/model`, so a target that is a *combo* name — the common case,
since an alias usually fronts a pool — was discarded and the entry fell back to
invented defaults. A pool whose members serve 1,048,576 tokens was advertised as
200,000, which is the number a client uses to decide whether its request fits.

The walk now follows the same chain dispatch follows: alias → combo → member,
recursing through members that are themselves aliases or combos, bounded to 16
hops to match the engine's `resolveAlias`. An entry advertises the minimum
across the catalog rows it can reach, and only the modalities every member
shares, because dispatch may pick any of them. The three aliases on the local
deployment now report 1,000,000/384,000 and 1,048,576/131,072 — the values in
the catalog — instead of the shared defaults.

### Discovery shows an alias, not the providers that share its name

A key allowlisted to three aliases also saw four provider rows on `/v1/models`.
The shadow filter in `PublicModelCatalogStore` compares a catalog row against
the allowlisted alias, but it compared the row's full `modelId` only. A provider
that nests a path inside its own model id (`cline-free/deepseek-v4.1-flash`,
`ali/deepseek-v4.1-flash`) has the alias's bare name and a different full id, so
it escaped the filter and was published as a separate, selectable model on a
provider the operator never named. Rows whose `modelId` is already bare were
correctly hidden, which is why the leak looked partial rather than total.

Both sides are now compared by bare name as well as full id, and the same
applies to combos. An explicitly qualified allowlist entry still wins — naming
`workbuddy/glm-5.3-flash` remains an unambiguous grant of that exact row. The
filter is covered by a DB-backed regression test on the real `listPublicModels`
boundary, including the nested-id shape that caused the leak.

### Share pages advertise the origin that serves them

A share page reached through a tunnel told its recipient to call
`http://127.0.0.1:12800`. The Base URL card copied the value the gateway sent,
and `configuredOrigin` preferred `LIANROUTER_PUBLIC_ORIGIN` — a variable pinned
to the OAuth redirect host, which is a loopback address in a local deployment —
over the origin the page was actually reached by. The `publicOrigin` option that
could have overridden it was never passed at its one construction site, so the
loopback branch always won.

The gateway cannot know that origin: a tunnel, a reverse proxy, and the OAuth
host can each differ from what the request reports. The browser is the only
party that knows for certain, so the share payload no longer carries an origin
at all and the share app derives the Base URL from `window.location.origin` —
the same source the `/v1` hint beside it already used. A regression test pins
the loopback case on both the payload and the rendered page.

### Client-version pins refreshed, and their sources documented

Every CLI/IDE impersonation pin in `operations/client-versions.ts` was re-read from its upstream source
rather than left to age. The stale ones were the pins that decide the `User-Agent` and version headers an
upstream gates on, so a drift there is a request rejected with "please make sure you're using the latest
version" rather than a visible error. `clineClient`'s `minVersion` floor moved with its fallback — the two must
travel together, or discovery can accept a version the provider has already stopped serving.

Two pins outside that table moved as well: the Antigravity client version (its electron-builder manifest now
reports a 2.x line well past the pinned value) and the Devin/Windsurf IDE and extension pair, which ship
together.

The lookups are now recorded in `PROVIDERS.md` — one row per entry, with the URL, the field read, and the
reason two entries cannot be fetched at all (`claudeSdk` lives inside a compiled binary; the Devin/Windsurf
update endpoints are private, so the IDE version comes from the release-notes page the download site links to,
and the extension version from the Marketplace query API). Refreshing a pin is now a fetch instead of a hunt.

### Error taxonomy: one status table, honest attribution, and a named context overflow

The public error codes were measured against three other gateway
implementations and audited against our own source. Six
gaps were found; four of the ideas found there were rejected on their merits
(substring classification, empty codes, contradictory tables, cooling a
credential for an unclassified failure). Two premises in the original analysis
were wrong and are corrected here rather than quietly dropped.

**Correctness — a client could not tell whose fault a failure was**

- An explicit error frame inside a `200 OK` was recorded only as a terminal
  `state: "failed"`, which `terminalFailure` rewrites to `transport_unavailable`
  (502, origin `lianrouter`). Three things were wrong with that. The client was
  told the *stream* failed when the upstream had named its own reason. The
  provider was never cooled down: `shouldCooldownPool` needs an
  `origin: "upstream"` 429, so a rate-limited provider kept being dialed. And
  because `pool-health-machine.ts` treats `transport_unavailable` as a pool
  fault, the **network pool was degraded** — blaming the egress proxy for the
  provider's rate limit. The chat, responses, and codex decoders now classify
  the frame through one shared `stream-error-frames.ts` classifier (the Claude
  and Gemini decoders already raised), so a rate-limit frame becomes
  `quota_exceeded` (429, provider-scoped), an overload frame becomes
  `platform_unavailable`, and a named overflow becomes `context_length_exceeded`.
  A frame that declares a failure with nothing recognizable becomes
  `platform_unavailable` rather than `invalid_request`: blaming the client for
  the provider's problem invited an identical retry. Classification reads
  structured identifiers only, never prose — a substring rule on a word like
  "capacity" fires on any message containing it, including text the client
  itself wrote. Each decoder's catch block now rethrows a `GatewayError`
  unchanged; without that, the classification was rewritten as a malformed-SSE
  failure and the code was lost anyway.
- 28 sites labelled upstream protocol corruption as `invalid_request` (502).
  A malformed SSE event, an empty stream, a body that is not JSON, a Claude
  stream that ends before `message_stop` — all told the client *"your request
  is invalid"*, so a well-behaved client retried a byte-identical request
  against the upstream that was already broken. These are now
  `platform_unavailable` (502) with `origin: "upstream"`. The origin move is
  part of the fix, not decoration: `ingress.ts` prefixes a `lianrouter`-origin
  message with "LianRouter Error:", which blamed the gateway for the provider's
  bytes — the same defect the HTML-error-page guard already corrected.
- There were **two** status→code tables, not one, and they disagreed. The
  second (`statusToErrorCategory`) mapped every upstream 5xx to
  `proxy_unreachable`, so the generic path used by seven providers reported a
  provider outage as "network proxy was unreachable" (the console's own
  wording). It also mapped 529 to a non-retryable code while the first table
  mapped it to a retryable one. Both callers only ever re-derived a code from
  it, so it is deleted and every caller reads the one table.
- `codex-errors.ts` pinned every non-auth/rate/proxy status — 5xx included — to
  `invalid_request`. A Codex upstream 500 reached the client as "your request
  was invalid" and telemetry recorded a client fault for a provider outage.
- `qoder.ts` kept a private copy of the mapping that sent every 5xx to
  `proxy_unreachable`. Because `pool-health-machine.ts` treats that code as a
  pool fault, a Qoder upstream outage **degraded the network pool** and could
  disable it — punishing the egress proxy for the provider's failure.

**New contract — one code, no synonyms**

- `context_length_exceeded` (413) names a request that exceeded the model's
  context window, which previously arrived as a bare `invalid_request` with no
  way for a client to know it should shorten the prompt. Detection reads the
  structured `error.code` / `error.type` identifiers only
  (`isContextLengthFailure`); prose is never matched, so an upstream that
  reports overflow only in a sentence keeps its generic code. A false "your
  prompt is too long" is worse than a missing one — it tells the client to
  truncate a request that was fine. `providerStatus` preserves the literal
  upstream status when the envelope is normalized to 413.
- `retry-after` is emitted on every response that carries real wait evidence
  (`retryAfterMs`, or `retryAt` converted to seconds), not only on a literal
  429. Several retryable failures are 503 (`admission_unavailable`,
  `proxy_pool_*`), and the client had no way to learn when to return. A 429 with
  no parsed evidence keeps its one-second floor; nothing is invented when there
  is no evidence at all.

**Documentation**

- `TRANSPORT.md` now documents all 29 codes with status, origin, retryability,
  and meaning, replacing a partial list that named 12 and omitted every status.
  `PROVIDERS.md`'s Qoder paragraph was corrected to match the shared table.

### Second cleanup pass: a stranded concurrency slot, a dropped model, and the last duplicates

The previous pass left a backlog. Re-verifying every one of its items against the
current source (rather than trusting the notes) found that most were already
done and several premises were simply wrong, but it also surfaced two real
defects and a set of round-trip regressions.

**Correctness — these were wrong, not merely untidy**

- A crashed request's concurrency slot could never be reclaimed. The Redis
  admission lease key's own TTL was set to exactly the `expires_at` horizon the
  lease hash recorded, so Redis evicted the hash at the same moment the sweeper
  became allowed to read it: `HGET state` returned nil, the sweep skipped every
  lease, and a process that died between reserve and release left its
  concurrency and tenant-concurrency slots held. Because every later
  reservation re-arms the counter's own TTL, a key still in use never recovered
  them. The key TTL now exceeds the reap horizon by a grace window. The
  existing sweeper test could not see this — its fixture kept every hash alive
  forever — so a new contract suite runs both stores against the same
  invariants with a Redis double that models eviction honestly.
- `grok-4.7` was dropped from live model discovery. The discovery allowlist in
  `default-registry.ts` accepted only `grok-4.5`/`grok-4.6` while `GROK_MODELS`
  and the request builder both served `grok-4.7`, so an upstream that advertised
  it had the model filtered away. Both the discovery filter and the
  reasoning-effort check now derive from `GROK_MODELS` instead of restating it,
  which is what let the lists drift apart in the first place.
- The Claude quota 429 cooldown never activated. `claude-quota.ts` compared
  `quotaCooldown.get(key) ?? 0 > now` — an absolute future timestamp against
  `0` — so a rate-limited credential was retried into the limit on every call.

**Performance — round trips removed from hot and periodic paths**

- The admission `purge` (key revocation) issued one `HGET` per lease while
  scanning; it now pipelines one round trip per scan page.
- The pool selector read cooldown entries with one `GET` per member; it now
  issues a single `MGET`.
- The quota refresh sweep resolved each account's cache age with one Redis round
  trip per account; it now batches per lens through the cache's own reader, so
  the key format stays owned by the cache module.
- Model discovery inserted discovered models one row at a time; it now batches.
- `checkAvailable()` ran a `PING` before every admission and IP-abuse check, on
  top of the atomic script that already fails closed. Both probes are gone:
  the store operations surface their own failure and the service maps it to the
  same bounded `admission_unavailable`.

**Schema**

- `telemetry_events (api_key_id, created_at)` had no index, so every render of a
  public share page aggregated the largest table in the schema with a scan.
  Added to `schema.ts`, the baseline, and as a hand-run migration
  (`drizzle/migrations/manual/0010_*`). Existing databases need the migration.

**Single owners and duplicates removed**

- `Counter` and `Gauge` duplicated their sample store, cardinality guard, `inc`
  accumulation, and rendering byte for byte; both now extend one base, with the
  rendered exposition unchanged.
- `openaiCacheControl` is deleted. Its ≤4-breakpoint check was already
  superseded by `validateCacheBreakpoints` at the preflight boundary (a typed
  400 before admission), and its 1024-visible-token minimum was never supplied
  by any production caller, so it enforced nothing. The rule it documented is
  gone with it.
- The last three hand-assembled terminal envelopes (in the Codex and Claude
  Messages decoders) now use `canonicalTerminal()`; the helper omits fields
  rather than emitting `undefined`, so the wire bytes are unchanged.
- Eight copies of the `output_index` coercion became one `readOutputIndex()`.
- Three copies of the source-tree walker became `test/helpers/source-tree.ts`
  (`token-saver.test.ts` keeps its deliberately broader variant), and one
  duplicated SSE `collect` moved to the shared fixture.
- `formatTokens` had two implementations with different signatures; the
  dashboard now owns one numeric version.

**Fixed a structural test defect**

`test/transport/streaming.test.ts` declared a `describe` that contained no tests
at all and wrapped a second `describe` of the same name, so seven tests ran under
a misleading label while `streamOf`/`collect` were each declared twice. Renamed
and hoisted; all ten tests still run.

**Tooling**

- `.claude/` is now gitignored. `git add -A` would otherwise stage entire
  duplicate repository trees from agent worktrees.

### Whole-tree cleanup: single owners, dead paths, six correctness fixes

A read-only audit of every `src/` layer and the dashboard produced 88 findings; a
second pass refuted three and corrected six before any code moved. The result is
one owner per concept, plus the correctness bugs the duplication had been hiding.

**Correctness — these were wrong, not merely untidy**

- In-memory admission budgets never rolled over. `InMemoryAdmissionCounterStore`
  (the `REDIS_MODE=single_instance_local` production mode) keyed its daily and
  monthly counters by api key alone, with no date bucket and no reset, so a key
  that exhausted its daily budget on day one was rejected every day after,
  forever. The Redis store avoided this by putting the bucket in the key; the
  in-memory store now does the same and records the bucket keys on the
  reservation — mirroring how the Redis lease hash stores them — so a request
  spanning midnight settles the bucket it actually charged.
- The Redis-less mode could not boot at all. `main.ts` threw when `redis` was
  undefined, while `readiness.ts` treats `single_instance_local` as "Redis not
  configured". `ProductionAppDeps.consoleApi` is now optional and the console
  mounts only when a Redis client exists, so that mode serves `/v1/*`, `/health`
  and `/metrics` with no console surface.
- First-boot setup skipped its advisory lock. A `typeof` probe fell through and
  ran the tenant, administrator and gateway-key creation unserialized when the
  handle could not take the lock. It now fails closed.
- Two ad-hoc health writes bypassed the health machine in
  `providers/discovery/probing-service.ts`. Both wrote `status: "degraded"` with
  `cooldownUntil: null`, clobbering the cooldown the classifier had just computed
  and parking the account in a state nothing recovers from. The second fired on a
  regex over the model's own answer text, so any probe whose sample contained
  "202" degraded the account.
- A registry failure was reported as "no adapter registered": `void error` threw
  away the cause and turned a real failure into a configuration-shaped message.
  The typed error now propagates.
- `scripts/build-icons.ts` broke a clean-checkout `bun run typecheck`
  (`TS2307: Cannot find module 'sharp'` — an undeclared dependency, an input
  directory that no longer exists, and committed outputs). Removed, with two
  other unreferenced scripts.

**Cold start**

- Boot blocked on two live network fetches before `getDb()`, holding the listener
  for up to the 4 s fetch timeout on a blackholed network while the pinned
  fallback was already serving correctly. Discovery is now fire-and-forget after
  the listener. `RUNTIME.md` documents the real boot order.
- The boot seed ran 72 sequential statements; each seeder is now one upsert.
  Verified against a real database that an operator's custom compatibility key
  still survives a re-seed.

**Security**

- The session cookie was marked `Secure` whenever `NODE_ENV=production`, so a
  plain-HTTP self-host looped the login page with no error. It is now keyed on
  `LIANROUTER_PUBLIC_ORIGIN`; the per-request upgrade for TLS and trusted proxies
  is unchanged.
- `retry-after` reports the real remaining lock instead of a hardcoded 3600, and
  `bun run doctor --reset-lockout <user> <ip>|--all` is the operator escape hatch
  that did not exist.
- `/auth/refresh` had no caller anywhere — the dashboard referenced it only in an
  exemption list — yet carried two live CSRF and mutation-throttle exemptions.
  The route, `refreshSession`, `store.refresh` and both exemptions are gone.
- CLI-tool configs no longer require pasting a raw secret. The console already
  stores a recoverable AES-256-GCM copy; `console/cli-tools/secret-source.ts`
  resolves it server-side from a key id, tenant-scoped, failing loudly
  (`api_key_unresolvable`) for a key with no recoverable copy instead of emitting
  a blank token. `POST /cli-tools/:toolId/apply` reports which delivery paths ran
  (`file` / `remote` / `both` / `none`), so a guide tool with no injectable config
  no longer claims a file write.

**One owner per concept**

- One record guard. `object` (41 uses) and `isRecord` (169) were byte-identical;
  `isRecord` now lives in `protocol/primitives` and 30 files migrated. That also
  removes a cross-layer cycle — `protocol` had been importing the guard from
  `transport/surface`, which imports from `protocol`.
- One terminal envelope. Eight hand-assembled copies became `canonicalTerminal()`,
  typed against a named `CanonicalTerminalEvent`, which removed five redundant
  casts with it.
- One terminal→error mapping. The streaming and non-streaming dispatch paths had
  drifting wording for the same conditions; `terminalFailure()` owns it now.
- One completion context. `completionContext()` replaces three copies of the same
  twelve-field literal, so a field added for one path cannot miss the other.
- One console error hook. 95 handlers wrapped their body in the same
  `try { … } catch { errorResponse(…) }`, 22 of them with the same message in one
  file. A group-level `error(consoleErrorHandler(msg))` produces the identical
  envelope, including `ValidationError` → 422.
- One tenant guard: eleven identical six-line access blocks in `account-quota.ts`
  became one line each, with the scope still explicit at every call site.
- One formatter set. Four `formatBytes` copies disagreed on the unit threshold,
  the decimal count and the placeholder, so the same byte count read as "0 MB" on
  Overview, "1536B" in Studio and "—" in Usage. `dashboard/src/lib/format.ts` owns
  bytes, duration, uptime and number.
- One wave scheduler (`runGrowingWaves()`), one provider-account invalidation
  helper, one clipboard hook, one modal focus contract (the Drawer re-implemented
  what `useModalFocus` already owned), one `ledgerKey`, one `isUniqueViolation` at
  the persistence boundary, one `REASON_META` table (three of the four originals
  were rebuilt per rejection), one `completeRequiredSchema`, one
  `stripEndpointBasePath`, and one `jsonResponse`/`streamOf`/`collect` for tests.

**Performance**

- `CompletionStreamEncoder` kept every canonical event and rescanned the array per
  text delta — O(n²) over a long completion — while retaining the whole response.
  It tracks three scalars.
- `liveProviderUpstreamHosts` returned a hand-rolled Map facade that allocated a
  fresh array per lookup on the dispatch path. It is a live closure over the
  registry's own map.
- The Usage page re-read the same preferences row per request on the list, detail
  and breakdown paths; it goes through the revision-cached reader.
- The Usage analytics queries no longer poll in a background tab, so a dashboard
  left open does not hit the gateway forever.

**Removed as dead**

`preContentEvents`/`attemptEventStart` (write-only), the `AsyncIterable` encode
overload and `encodeResponsesStream` (zero callers), the `canContainToolResult`
re-export shim, `reconstruct()`, `assertBounded`, `stateStore.delete()`,
`attemptDailyCheckin` + `resetDailyCheckinLedger` (four tests migrated to the
growth pass), the `ci-fixtures` test island (705 lines), `TtlCache.has`,
`isSecretKeyName`'s options object, `getCount` from the IP-abuse store contract
and its Redis implementation, `CLAUDE_OAUTH_*` and `CODEBUDDY_INTL_*` aliases,
`upstreamIdForIntl`, `StatusBadge` (which rendered CSS-less classes),
`isQuotaStale` and its mirror constant, a forwarding `isValidDatabaseUrl` shim,
stale `.dockerignore` entries, and two byte-identical test blocks.

**Deliberately not applied**

- `exchangeCodeVia` is live (`exchangeCode` → the console OAuth callback);
  deleting it would have broken OAuth login. The first audit called it dead.
- Allowlisting the ingress header record would be fail-open — the record reaches
  surface detection and every parser, so a new header would become invisible.

The one exception is now resolved in the other direction: `openaiCacheControl`
was kept in that round as "the only implementation" of a 1024-visible-token
minimum, but no production caller ever supplied a token count, so the rule
enforced nothing while its ≤4-breakpoint check was already superseded by
`validateCacheBreakpoints`. It is deleted: the function, its two payload types,
both call-site spreads, its tests, and the `TRANSPORT.md` claim. The ≤4 limit
keeps its single owner at the preflight boundary.

Two further removals were reverted after verification: the `typeof db.transaction`
probe in `account-health-service.ts` is load-bearing for a partially-implemented
test double, and `InMemoryIpAbuseStore.getCount` is used by tests as
introspection. Both were restored with comments explaining why, rather than
removed for symmetry.

**Configuration**

`LIANROUTER_KIMI_QUOTA_BASE_URL` replaces the undocumented `KIMI_CODE_BASE_URL`
read and is declared in `CONFIG_SPEC`, so it is covered by the drift check.


### Proxy pool status
- Consolidated the tool-result placement rule that had been re-derived (and gotten wrong) in eight places. "A tool
  answer may live in a `tool` turn **or** a `user` turn" is a fact about the canonical model, so `canContainToolResult`,
  `toolResultParts` and `toolCallParts` now live beside `CanonicalMessage` and every consumer uses them: the buddy drop
  policy, the orphan scan, the interleaved-batch repack, the Codex orphan repair, and the Chat, Messages, CommandCode,
  Qoder and Devin encoders. A `role === "tool"`-only check missed every Messages-origin history, which caused three
  separate upstream 400s: `tool_call_sequence_broken`, "tool calls and tool results do not match", and the
  thinking-mode reasoning replay — the last because the buddy policy stripped a *complete* round's `tool_calls` while
  leaving its result behind, so the replayed reasoning turn no longer had a call to attach to. A shared contract test
  asserts the rule across all consumers.
- The thinking-mode 400 ("the reasoning content from the previous turn must be passed back in thinking mode") is fully
  closed, across three shapes the Chat encoder got wrong. An assistant turn carrying `tool_calls` dropped
  `reasoning_content` — exactly the turn a thinking model emits it on. The field was gated on non-empty text, so a
  `display: "omitted"` thinking block (empty text plus a signature) lost it. And a reasoning-only assistant turn was
  dropped entirely. The field is now emitted whenever an assistant turn carries a reasoning part, regardless of text
  length. It stays assistant-only: leftover reasoning on a user turn folds into the preceding tool message as before.
  Separately, `backfillDeepSeekReasoningContent` wrote an **empty** `reasoning_content` onto assistant turns with no
  trace, which the upstream reads as thinking-mode-with-the-reasoning-stripped; it now only writes the field when a real
  reasoning trace exists.
- A provider that states its reset as an **absolute instant** now sets the cooldown correctly. WorkBuddy/CodeBuddy
  `6004` answers a 429 with "your usage will reset at 2026-09-24 02:12:51 UTC+8", but `parseProviderResetDuration`
  only understood relative durations ("in 3 hours"), so the account fell back to the 15-minute default — it
  re-entered rotation and failed every request inside the provider's own reset window. Absolute timestamps are now
  parsed (including a bare `UTC±H` offset), and the provider's stated reset always wins over the fallback.
- Fixed three upstream-failure shapes that surfaced as unusable client errors:
  - A `toolResult` orphan living in a **`user`** turn (every Anthropic Messages tool flow re-homes results there)
    survived the orphan scan, which only inspected `role: "tool"`; `chat.ts` then emitted it as an unpaired
    `role:"tool"` message and the upstream rejected the whole history with "tool calls and tool results do not
    match". The scan now uses the shared `canContainToolResult()` rule.
  - The buddy-family drop policy (`dropIncompleteToolRounds`) ran *after* the generic repair, which had already
    synthesized a `<missing tool output>` result for the unanswered call — making every partial batch look complete
    and silently disabling the policy, so `assistant[c1 c2] + tool[c1]` still dispatched. Dropping now runs first.
  - A non-SSE, non-JSON upstream body (plain text, garbage, or an HTML page on a 2xx) threw a bare `SyntaxError`
    from `res.json()`, which no classifier recognizes: telemetry recorded `unknown_error` and the client got a 500
    "the upstream failure could not be classified". It is now a typed 502 `transport_unavailable` carrying the
    upstream's own message, and a JSON error envelope on a 2xx is surfaced instead of decoding as an empty success.
    HTML error pages are also attributed to `upstream` instead of blaming the gateway.
- Proxy HTTP 402/407 responses now report `Proxy reachable`, disable the affected pool from
  routing, and appear in Health & Activity without misclassifying the error as a provider failure.
- Upstream disable policy is now explicit: only real credential evidence disables an account.
  Deterministic content-policy rejections (`11140`) and hosted-tool failures
  (`web_search`/`x_search`/`web_fetch`) never do, a 402 quota response cools down instead of
  disabling, and a 407 is `network`-origin so it can never mutate an upstream account.
- The buddy family (`cb`/`cbcn`/`workbuddy`) is the one policy exception: its `11140` block keeps
  failing every subsequent invocation, so the account is parked in a 24h `policy_blocked` cooldown
  (never `disabled`) to stop routing from selecting it.
- xAI Grok Build free-tier exhaustion (`subscription:free-usage-exhausted`, "included free usage",
  "rolling 24-hour window") is a 24h `quota_exhausted` cooldown instead of the generic 1h fallback —
  it no longer parks the account as `degraded` and can no longer re-enter rotation inside the
  provider's own reset window.
- Account and proxy-pool health delays are operator-tunable through `LIANROUTER_ACCOUNT_*_COOLDOWN_MS`
  and `LIANROUTER_POOL_COOLDOWN_MS`; upstream `Retry-After`/reset evidence still wins over every
  fallback.

### Breaking cleanup contracts

- Removed environment knobs that were never operator policy: `LIANROUTER_SERVER_REUSEPORT`
  (always on), `LIANROUTER_ELYSIA_PRECOMPILE` (derived from `NODE_ENV`),
  `LIANROUTER_PROXY_KEEPALIVE_TIMEOUT` (fixed 60 s), `LIANROUTER_IP_ABUSE_MAX_KEYS`
  and `LIANROUTER_IP_ABUSE_CAPACITY_PER_KEY` (fixed store bounds), and the
  `LIANROUTER_ANTIGRAVITY_{VERSION,CL,OS,ARCH}` client fingerprints (pinned
  constants; the version still tracks the upstream manifest).
- `LIANROUTER_MODEL_CATALOG_CACHE_MAX_ENTRIES` and
  `LIANROUTER_GC_ON_MEMORY_PRESSURE` became constructor parameters instead of
  environment variables; they were test seams rather than deployment settings.
- `src/config.ts` now declares every knob it reads in one `CONFIG_SPEC` table,
  and `test/config-env-drift.test.ts` derives the documented variable set from
  it. The drift check previously scanned only `process.env.X` dot access, so
  bracket reads (`process.env["X"]`) escaped it entirely; both forms are now
  collected, and the one remaining indirect reader (`REDIS_MODE`) is declared
  explicitly.
- Removed the four always-null `telemetry_payloads` body columns
  (`response_body`, `client_response_body`, `provider_request_body`,
  `provider_response_body`) from `schema.ts` and the baseline. No writer ever
  filled them: the capture path stores `{ _payload_ref }` in `request_body` and
  the bodies live in the frame file that reference names, so the readers
  overwrote all four from the frame. Existing databases converge with the
  hand-run idempotent DDL in
  `drizzle/migrations/manual/0005_drop_telemetry_payload_body_columns.sql`.
- Removed the eleven per-provider CLI client-version env overrides
  (`LIANROUTER_{QODER,OPENCODE,COMMANDCODE,GROK,CODEX,CODEBUDDY,KIMI_CLI,CLINE_CLIENT,CLINE_SDK,WORKBUDDY_CLIENT,WORKBUDDY_CLI}_VERSION`).
  They existed to freeze a version offline or force one the registry had not
  published; neither is operator policy, and a stale pin silently defeated the
  `minVersion` guard that protects providers gating on a specific artifact.
  `createClientVersionResolver` now takes no `envVar` and resolves
  discovered → pinned fallback, with `reset()` as the test seam.
- Quota cache writes use the v2 envelope; reads tolerate the legacy bare form
  only during the N release, with the legacy branch and SCAN invalidation
  scheduled for removal in N+1.
- Provider routing persists `rotateCount` — the number of requests one account
  serves before round robin advances (clamped 1..1000); exact model lookup no longer
  guesses from suffixes or bare ids and returns the qualified model contract.
- Studio persists one `toolRounds` representation; `toolCalls` is derived only
  for display.
- Missing active pools are an explicit 503 (`pool_unavailable`) rather than a
  silent fallback to the first pool.
- Removed the `contentStrip` runtime preference and its `stripContentTypes()`
  module. It was stored, validated, and returned but had no dispatch consumer —
  and as a route-blind pre-strip it would have preempted capability routing.
  Modality support is already handled, in order, by candidate filtering, then
  model fusion (`fusion:*`, then same-provider capable models), and only then by
  the preparer's degrade ladder, which substitutes a `[image]`-style text
  placeholder and logs `degradedCapabilities`. One path, not two.
- `buildCapabilityProfile()` grants `reasoning`, `reasoningEncryptedContent`,
  `tools`, and `parallelToolCalls` unconditionally. A `false` in
  `models.reasoning` or `models.tool_call` — whether a discovered row recorded
  it for lack of metadata or a builtin/manual row set it explicitly — no longer
  strips the request. The upstream decides whether it can serve them. Content
  modalities still fall open for every non-`native` wire, and `web_search`
  still follows the row.

### Routing & CLI mapping

- Added API-key-scoped CLI model mapping via the `routing:cli_mapping` scope.
  Keys without the scope retain ordinary model/alias routing and are never
  remapped by CLI source-to-target rows.
- Network pools gained a per-tenant round-robin selection strategy
  (`GET`/`PATCH /network/pools/strategy`, `pool_routing_settings` table):
  `round_robin` strides the per-tenant cursor by `rotateCount` positions per
  admission (mirroring the account strategy's 1..1000 clamp), with full/cooldown
  pools failing over to the next offset. `least_loaded` remains the default,
  and the Proxy page exposes the toggle.
- Claude Code family selectors (`sonnet`, `claude-sonnet-4-5`,
  `claude-sonnet-5`, and related variants) now resolve through the same CLI
  mapping slot without defining fake native provider models.
- Unified provider identity and routing across exactly 40 bundled providers via
  `RAW_BUNDLED_PROVIDER_METADATA` and declarative capability matrices.
- Preserved CLI aliases through the in-memory route snapshot and exposed the
  post-mapping `routedModel` beside the client-requested model in Console Log.
- Credential decryption failures now surface as account/pool authentication
  failures with actionable re-save guidance instead of generic unknown or
  transport errors.

### Architecture & composability

- Reorganized `src/providers/` by domain ownership: provider implementations reside under `integrations/`, shared infrastructure is partitioned into `authentication/`, `quota/`, `discovery/`, and `operations/`, and foundational registry contracts stay at the root.
- Clean root module relocations: moved single-child nested controllers directly to their domain root (`src/transport/dispatch/proxy-request.ts`, `src/providers/discovery/probing-service.ts`) and eliminated redundant directories.
- Clean feature cutoff: completely excised the legacy Filter Sanitize feature cluster end-to-end (removed runtime text scrubbers, dashboard routes, query hooks, database tables, and baseline schema artifacts) with zero backward-compatibility facades.
- Dead-code sweep with no compatibility aliases: removed the unreachable canonical `citation` content variant and its consumer branches, the dead `extension_fields` provider opt-in with its field-promotion mechanism, 39 unused persistence row-type aliases, and the unused generation-control passthrough fields, client-version refresh wrappers, quota target listers, upstream status mapper, and provider URL/User-Agent constants left behind by earlier refactors.
- Removed the remaining declare-thread-discard fields: `OpenAICompatibleAdapterConfig.model_discovery_endpoint` and the `ApiKeyProviderSpec.discovery` option that only fed it, `BundledProviderCatalog.endpointsByProvider`, `ProviderDispatchContext.network_binding` (with `buildUpstreamDispatchContext`'s now-unread `binding`/`candidate` inputs), `TransportPipeline.stages`, `SURFACE_DESCRIPTORS[].pathPrefixes` (an array-of-one whose inner `surface` restated the descriptor's own), `KimiModelBootstrap.thinkingMode`, `QoderModeProfile.cosyVersion`, `ClaudeCredentialPolicy.header_name`, `GuideStep.copyable`, `StudioSessionSummary.mediaCount`, and the dashboard's `ProxyPoolSummary.{disabled,configuredMaxConcurrency}`. `responseParts` no longer extracts a `reasoningSignature` no caller read, and the three one-line surface usage wrappers now call the `providers/usage.ts` builders directly.
- Removed the remaining restated-vocabulary tables: `REJECTED_HEADERS` (a drifted second copy of the security layer's `BASE_PROTECTED_HEADERS`, now read through `isProtectedHeader`), `LOG_LEVELS` (the `CONSOLE_LOG_LEVELS` tuple is the single source and `ConsoleLogLevel` derives from it), the settings `RESPONSES_*`/`MESSAGES_*`/`REDIS_MODES` arrays that restated their own union types, `mapReasoningEffortToWireTier`'s unreachable identity table, and the re-exported `GROK_VERSION`/`CODEBUDDY_TRANSPORT_VERSION`/`CODEBUDDY_OAUTH_VERSION` aliases (every consumer now reads the `FALLBACK_*` constants).
- `GatewayShellDeps` (the route-only constructor in `src/app.ts`) now declares only the knobs route-only mode reads. The six transport/console options it accepted but silently ignored — `db`, `resolvePeerAddress`, `trustedProxyBoundary`, `maxBodyBytes`, `requestDeadlineMs`, `verifiedHttps` — are gone, so passing one is a compile error instead of a no-op. The route-only constructor itself stays: `bun run build:aot` and no-database boot depend on it.
- Protocol dependency inversion: error mappers, tool prefixing, and OAuth token ceilings reside in `src/protocol/`, keeping transport codecs decoupled from provider internals.
- Deduplicated shared logic that had been copied per provider and per surface. The CodeBuddy family (`cb`, `cbcn`, `workbuddy`) now shares one `src/providers/integrations/buddy-chat-shared.ts` for payload normalization (mandatory `stream`, conditional `reasoning_summary`, agent-field stripping) and consecutive-`user`-turn coalescing; each provider keeps its own identity headers and catalog table. The Messages surface reads `stringValue`/`finiteNumber` from `protocol/primitives` like every sibling surface instead of redefining them, and `provider-registry.ts` re-exports `BundledProviderId` from `provider-metadata.ts` instead of declaring a second copy.
- Collapsed pure forwarding aliases into their canonical implementations (`sanitizeSchemaForAnthropic`, `freezeSnapshot`, `REASONING_EFFORT_VALUES`, the `PROVIDER_CUSTOM_HEADER_*`/`PROVIDER_PROTECTED_HEADERS` header constants, `CLAUDE_CODE_COMPATIBILITY_VERSION`) and removed a duplicated `OptionalIntConfigEntry` declaration in `src/config.ts`.
- Extracted the buddy-family Tencent billing-meter parser into `src/providers/integrations/buddy-quota-shared.ts`. `codebuddy-quota.ts` and `workbuddy-quota.ts` had carried the same refill/bonus split, cadence labelling, and bonus numbering twice; each now keeps only its endpoint, identity headers, and display name. The shared module's behavior is covered by `test/providers/integrations/buddy-quota-shared.test.ts`.
- Extracted the buddy-family auth token envelope into `src/providers/integrations/buddy-oauth-shared.ts`, removing the duplicated `data.{accessToken,refreshToken,tokenType,expiresIn}` accessor from `codebuddy-oauth.ts` and `workbuddy-oauth.ts`. Their header sets and response-code handling stay per provider — those have genuinely diverged.
- Finished that extraction: the buddy-family device login is one flow again. `buddy-oauth-shared.ts` now owns the state POST, the `11217` token poll, the refresh POST, the identity header set, and the JWT account label behind one `BuddyOAuthClient` parameterized over a `BuddyOAuthVariant`, so `codebuddy-oauth.ts` and `workbuddy-oauth.ts` hold only their variant — endpoints, domain, platform, user agent, and envelope-code reading. This supersedes the note above that header sets and response-code handling must stay per provider; the one real divergence is preserved and pinned by `test/providers/integrations/buddy-oauth-shared.test.ts`: CodeBuddy reads the envelope code strictly, WorkBuddy through `Number()`.
- Unified the responses-native model-id predicate: `isInferhubResponsesModel` and the discovery-local `isResponsesNativeModelId` were the same rule stated twice, so both now read `isResponsesNativeModelId` from `src/providers/model-definition.ts`.
- Extended `buddy-chat-shared.ts` with `applyBuddySystemPrompt`, the message envelope every buddy variant with a fixed leading prompt applies (drop caller `system`/`developer` turns, install the variant's prompt, rebuild bare string user content as a typed text block, coalesce consecutive user turns). `codebuddy.ts` and `workbuddy.ts` had carried it verbatim; each now passes only its own prompt constant. CodeBuddy CN keeps its own path — it neutralizes caller system text rather than replacing it — and shares only `coalesceConsecutiveUserMessages`.
- Moved the two test-only modules that lived under `src/` to `test/helpers/` (`provider-dispatch.ts` from `src/providers/integrations/test-helpers.ts`, `cli-injector.ts` from `src/console/cli-tools/injectors/test-helpers.ts`), migrating all four importing suites. `src/` now contains production code only, and the coverage gate no longer measures test scaffolding as production lines.
- Moved the shared message-text extractions into `src/transport/canonical-model.ts`: `firstUserText` (Antigravity session seed, [CC] billing suffix) and `joinTextParts` (Cursor, Devin, and CommandCode single-string wire fields) each replace a per-provider copy, so the captured shape is defined once.
- Extracted the provider/account operations layer into `src/console/providers/catalog/provider-operations.ts` (`createProviderCatalogOperations` + `ProviderCatalogConfig`), matching the existing `model-operations.ts`. `routes.ts` now holds only the Elysia body schemas and `createProviderCatalogRoutes` (823 → 386 lines).
- Moved the native Codex Responses-compact handler into `src/transport/dispatch/responses-compact.ts`. `proxy-request.ts` keeps only the canonical dispatch path and no longer imports the compact route's preparer, model predicate, or adapter.
- `ProviderProbingService` builds its provider wire context through one `wireContextFrom` helper and reads the provider row through one `loadProviderWireRow` helper, replacing three inline context literals and two duplicate selects. Static-endpoint resolution now goes through the exported `staticEndpointForWire` instead of a private second copy, and the unreachable static-definition merge in `persistDiscoveredModels` is gone.
- The API-key model allow/deny rule has a single implementation: `modelRejectionReason` in `src/security/api-key-auth.ts` returns `ModelRejectionReason | null`, and `isModelAllowed` is now its boolean projection. `admit()` no longer runs a second, independently written copy of the same rule.
- Split `dashboard/src/routes/ProviderDetail.tsx` into four props-only modules under `dashboard/src/routes/provider-detail/` (`RoutingStrategyCard`, `Accounts`, `OAuthDialogs`, `Models`), taking the route file from 2621 to 486 lines with no behavior change.
- Moved Studio's client tool layer into `dashboard/src/routes/model-lab/tools.ts` and its key-persistence unit into `dashboard/src/lib/studio-session-storage.ts`, so the tool-execution tests no longer pull in the whole route module.
- Removed the never-read Gemini thought-signature capture from `protocol/response/gemini.ts` (`responseParts` no longer returns `reasoningSignature`, per call or per response — none of its four consumers read it, and the outbound `thoughtSignature` emit in `protocol/request/gemini.ts` is untouched). The same pass collapsed the three one-line surface usage wrappers (`outputUsage` in `chat/encode.ts`, `wireUsage` in `messages/encode.ts`, `usageToWire` in `responses/encode.ts`) onto the `providers/usage.ts` builders they renamed, so each surface now calls the canonical usage-to-wire home directly.
- Deleted four single-caller indirections that carried no policy. `devinModel` in `integrations/devin/catalog.ts` became a plain `defineModel({...})` literal, the idiom the other catalogs already use. `encodeCursor`/`encodeEventCursor` in `console/domains/{audit,stats}/store.ts` went away with their `encodeCursor as encodeGenericCursor` import aliases, the `{createdAt, id}` projection now written at the call site — which also dropped two non-null assertions. `getToolDef` in `console/cli-tools/contracts.ts` went away with it: its one caller's job is membership, so `CliToolService.isValidTool` is now `Object.hasOwn(TOOL_REGISTRY, toolId)`. That is a fix, not a simplification — the old `TOOL_REGISTRY[id as ToolId] ?? null` walked the prototype chain and reported `true` for `"toString"`, `"constructor"`, and `"__proto__"`, on a gate that `saveMappings` reads `TOOL_REGISTRY[toolId]` right behind; `test/console/cli-tools/cli-backend.test.ts` pins it. `createPerformanceOperations` in `console/domains/performance/routes.ts` was a factory with one caller and no test, unlike every sibling domain's operations layer, so its two statements moved into the route handler.
- `console/settings/contracts.ts` no longer re-exports `RedisMode`. The type belongs to `persistence/readiness.ts`, and the re-export's only consumer was the dashboard's type-mirror block in `dashboard/src/lib/contracts.ts`, which now imports it from the canonical module.
- Collapsed the hand-restated literal unions that fed Elysia body schemas into projections of the canonical runtime tuples. `WIRE_FAMILIES` (`transport/canonical-model.ts`), `REASONING_EFFORTS`, `TRANSPORT_KINDS` (`network/pool/agent.ts`), `CREDENTIAL_KINDS`/`ACCOUNT_STATUSES` (`console/providers/catalog/contracts.ts`), `POOL_KINDS`/`POOL_STATUSES` (`console/routing/pools/contracts.ts`), `SHARE_LINK_KINDS` (`persistence/schema.ts`), and the probe's deliberately narrower `PROBE_REASONING_EFFORTS` (`providers/discovery/discovery-types.ts`) are now the single declarations; the TypeScript unions derive from them and a new `literalUnion` helper (`console/shared/elysia-schema.ts`) builds each `t.Literal` union from the same tuple. `t.UnionEnum` was rejected as the helper: it stamps a `default` of the first member, which would make an absent body field validate as that member instead of staying absent. Every rewritten schema was diffed against its pre-change literal list and emitted JSON — all twelve byte-identical. The routing and combo schemas now read `ROUTING_STRATEGIES` and `modelComboStrategy.enumValues` directly, so a new strategy cannot land in the tuple and be missing from the HTTP boundary.
- Structural copies in the console now derive from their source. `UpdateProviderRoutingRequest` is `Partial<ProviderRoutingSetting>` (it had restated the six fields, drifting from the runtime type and the body schema), `UpdateRuntimeSettingsRequest` is `ConsoleSettingsPreferences`, and `StudioSessionRow` is `typeof studioSessions.$inferSelect` — which let `DrizzleStudioSessionStore` drop its nine-field `map()` and return rows directly. `CONSOLE.md`'s "five coordinated edits" note for a new runtime preference is now three, because the request type is the persisted bag.
- Merged the remaining provider-family duplication. The buddy static catalogs share one `buddy-catalog-shared.ts` (the seven-field `BuddyRawEntry` tuple and `makeBuddyModel`), so `makeCodebuddyModel` and `makeWorkBuddyModel` are gone; identity headers deliberately stay per provider. `cursor`, `devin`, `kimi`, and `muse` each exported a class *and* a factory *and* a singleton for one adapter, with tests split between the two seams — the class is now module-private and the factory is the one construction path, matching the other sixteen adapters. The Gemini-family SSE line policy is one `decodeGeminiStreamEvent` in `protocol/response/gemini.ts`, shared by Gemini and Antigravity; the two real divergences stay at the call site, since `[DONE]` means *skip* to one and *stop* to the other. `codexJwtAccountId` reads its claims through the shared `decodeJwtPayload` instead of a local `atob(…replace(/-/g,"+")…)`: the two agreed on every ASCII payload, but `atob` decodes to a Latin-1 string, so a payload containing multi-byte UTF-8 came back mojibake. `provider-version-cache.ts` and `model-discovery-cache.ts` had each hand-rolled the same `Map<number, TtlCache<T>>` + `cacheFor(ttlMs)` memo; `TtlCacheFamily<T>` in `runtime/ttl-cache.ts` now owns it.
- `providers/discovery/probe-wire.ts` no longer carries its own `DISCOVERY_CONFIG_BY_PROVIDER` endpoint table — it was a byte-identical second copy of the registry's `endpointPathsByWireFamily`, and it had already drifted. `discoveryPathsFor` reads the registry, so endpoint paths are declared once. That measurement surfaced three real defects, all fixed and pinned by `test/providers/endpoint-map-parity.test.ts`: `ollamacloud` advertised `native` and `messages` paths that its adapter spec rejects with `capability_unsupported`, and `opencodeft`/`opencodezen` advertised a `messages` path with no catalog row and no support in `supported_wire_families`.
- Fixed a silent stream-truncation bug in the Qoder adapter. Its pre-stream deadline was released only in `finally`, so the timer stayed armed across the response body; every other streaming adapter releases it as soon as headers arrive, because from there the gateway's stall/first-chunk watchdog owns the body. The symptom was silent rather than loud — `decodeSseEvents` cancels its reader on abort, so the read resolves as *done*, the loop exits, and `qoderBodyToCanonicalEvents` then synthesized a `state: "complete"` terminal for a body it never finished reading. A healthy slow stream came back as an empty successful response. `test/providers/integrations/qoder.test.ts` reproduces it and fails without the fix.
- The dashboard's session mirror is derived, not hand-written, and finally guarded. The backend `SessionStatusResponse` is now a discriminated union on `status` (the route already emitted every authenticated field together, so the flat optional bag let the mirror omit `username` and mark `display_name`, `is_first_boot`, and `session_expires_at` required without a compile error). `dashboard/src/lib/contracts.ts` aliases `SessionResponse` to it and pins `SessionUser`'s field set in `dashboard/src/session-parity.test.ts`; the two dashboard fixtures missing `username` were corrected. Two further unguarded dashboard provider-id copies — `ProviderIcon.tsx`'s `iconAssets` and `Providers.tsx`'s `FREE_*`/`FOUNDING_IDS` sets — are covered by `dashboard/src/provider-lists-parity.test.ts`. That guard immediately caught a real drift: `workbuddy` had no icon entry, so every WorkBuddy row rendered initials instead of the logo.

### Provider ecosystem & protocol fidelity

- **Codex and Claude model SKUs now expose the current provider catalog.** Codex gains
  `gpt-6-sol`, `gpt-6-luna`, and `gpt-daybreak-blue-latest`, and its `gpt-6-astra`/`gpt-5.5`
  context windows are corrected to the 272k the ChatGPT Codex backend actually serves (the 5.6
  generation keeps 1M). Claude gains `claude-mythos-5`, `claude-mythos-5-1`, and `claude-opus-5-5`
  on both the Claude Code and API-key surfaces plus the discovery fallback, with
  `claude-sonnet-4-6` output and `claude-opus-4-5`/`claude-sonnet-4-5` limits aligned to the
  anthropic catalog. Reasoning-effort ladders follow the reference per model — budget-era Claude
  drops `max`, the 4.6 pair stops at `high`, new-gen Claude and the OpenAI 5.6/6/daybreak rows take
  `max` without `minimal`, and `gpt-5.5` takes neither — enforced at the Messages codec as well as
  the chat/Responses codecs. The Claude fingerprint is now a view over `VERSION_SOURCES`: the CLI
  fallback moves to `2.1.280` (current `@anthropic-ai/claude-code`) and the SDK version to
  `0.112.1`, the release-bundled value the Claude Code release ships into the OAuth refresh User-Agent, replacing
  npm's standalone-SDK latest, which never matched what Claude Code ships. The Codex adapter also
  warms its version cache through the adapter's own fetch instead of `globalThis.fetch`.
- **A reasoning effort a model cannot serve no longer kills the request.** `mimo-v2.6` answers
  `minimal`, `xhigh`, and `max` with a bare `500 {"type":"error","error":{"message":"Internal server
  error"}}` that names no parameter — a client asking for `xhigh` simply saw the request die, with
  nothing to act on. Verified live against OpenCode's `/zen/v1` on 2026-09-22: `low`/`medium`/`high`
  and an omitted field answer `200`, while that model's siblings on the very same endpoint
  (`mimo-v2.5-free`, `nemotron-3-ultra-free`, `big-pickle`) accept the full ladder — so the narrowing
  is a property of the model, not the route, and the resolver now applies it there. Every level the
  clamp can return is accepted by all hosts of the id, so the worst case for a host that would also
  take `xhigh` is one tier below what was asked instead of a failed request.
- Proxy pools now record network/tunnel failures as health events and enter `degraded`/`cooldown`,
  leaving new route snapshots until a successful pooled request, operator recovery, or expiry sweep.
  The Proxy page shows recovery and health history, and its existing SSE stream now carries pool
  status/error transitions alongside live inflight usage. Provider-scoped upstream 429 cooldowns
  remain per-provider and do not sideline an otherwise healthy proxy.
- **OAuth failures now say what to do.** A token exchange that threw a `GatewayError` authored by one
  of our own integrations showed only "token exchange failed — check the console log for details", so
  an actionable reason — for example a provider integration reporting that a required local resource is
  unavailable — was visible nowhere but the server log. `GatewayError.origin` already marks which
  boundary authored a message, and its contract calls a non-upstream error safe to expose, so a
  `lianrouter`-origin message is now shown as-is. Upstream bodies, network failures, and arbitrary
  throws keep the generic wording — an upstream response can echo credentials.
- Prompt-cache identity is now surface-independent: `resolvePromptCacheKey` reads the caller's
  explicit cache key from any wire (chat `extension:prompt_cache_key`, Responses
  `extension:responses.prompt_cache_key`, Messages `extension:metadata_user_id`) before falling
  back to the inbound session id, so switching surfaces mid-conversation no longer misses the
  upstream cache. Client IP stays out of the key — it is telemetry, not cache identity.
- Cline `api_key` accounts probe `/models` for connectivity instead of the OAuth-only
  `users/me` surface: keys carry no OAuth envelope and upstream exposes no quota endpoint for
  them, so a 401 from `users/me` would be an unactionable credential verdict. The OAuth path is
  unchanged.
- Tool-history repair now covers all three shapes an OpenAI-compatible upstream rejects with `tool_call_sequence_broken` (WorkBuddy/CodeBuddy code `11148`), not just one. `repairRequestToolCalls()` previously synthesized a `<missing tool output>` result for a `toolCall` with no answer — but left a **`toolResult` whose `toolCall` is absent** and left results **split by an interleaved turn** (Codex's `image_resize_notice` lands between two parallel results) untouched, and both are rejected the same way. It now drops orphan results, fills missing ones, and repacks interleaved batches so results are contiguous. This matters because a broken history stays broken: the client replays it on every later turn, so one bad round kills the whole conversation. Verified end to end — the orphan result reached the wire before the fix and does not after.
- Upstream error envelopes whose code is a **number** with the specific string nested in `extError` (the WorkBuddy/CodeBuddy shape) lost both their code and their message: `mapUpstreamHttpError` read only a nested string `code`, and `extractUpstreamMessage` never looked at the top-level `msg`. A 400 that explained itself exactly — "tool calls and tool results do not match" — reached the operator as an empty message with no provider code. Both are now extracted, preferring the most specific string available.

- The base-catalog lookup now resolves context/output limits and pricing **per provider**. A bare model id is not unique in the models.dev snapshot: `claude-sonnet-4-6` is recorded under 32 providers, and 428 bare keys disagree about `context` (503 on `output`, 551 on pricing). The lookup kept the first row it saw, so the winner was whichever provider sorted first — `302ai` — and a LianRouter model could report a reseller's limits and price. `resolve(providerId, modelId)` still prefers an exact `provider:model` hit; the bare fallback now answers only when every row for that id agrees, and returns `undefined` otherwise so the caller keeps its own declared values. Discovery callers pass their `providerId`, so limits come from the row for the provider actually serving the model. Two existing tests were asserting the old arbitrary winner (`cb:hy4-preview`, `cb:deepseek-v4.1-flash` — `cb` has no row in the catalog at all) and were corrected to assert the new, honest behaviour. Also removed `refreshWorkBuddyClientVersion`, which had no caller.

- **Codex Responses**:
  - Enforced `fc_` prefix compliance on tool call items in Responses payloads, resolving upstream validation rejections.
  - Resolved duplicate reasoning summary emissions by deduplicating delta streaming chunks against terminal `output_item.done` summaries while preserving encrypted continuation state.
  - Attached persistent `prompt_cache_key` mapped to the active session identifier (`effectiveSessionId`) on every turn, matching official `codex-rs` caching behavior.
- **Qoder (Modern Cutover)**:
  - Completely decommissioned legacy COSY v0.1.43 profiles and switched exclusively to `MODERN_PROFILE` pointing to `https://api2.qoder.sh`.
  - Added dynamic version resolution via `createClientVersionResolver` targeting npm `@qoder-ai/qodercli` with automated TTL caching and modern `1.0.22` fallback.
  - Injected modern business headers (`cosy-business-product: "cli"`, `cosy-business-type: "agent"`, `cosy-scene: "assistant"`, `x-model-key`, `x-model-source`) and enabled top-level system prompt mirroring into `chat_prompt` and context.
- **Custom (BYOK) Providers & CLI Identity**:
  - Added official CLI request header emulation for custom OpenAI-compatible (Codex CLI User-Agent & originator) and Anthropic-compatible ([CC] CLI User-Agent & Stainless headers) endpoints.
  - Supported optional `cli_identity` toggle in `CompatibilityProfile` and exposed it via dashboard modal controls.
  - Fixed custom provider model discovery in the dashboard so custom endpoints never hide the "Fetch models" action, while cleanly hiding it for builtins lacking discovery implementations.
  - Model discovery no longer overrides the provider's own wire contract. The generic `/models` fetcher carries no wire information, so it guessed a family from the model id alone — `chat` for everything, `responses` for `gpt-5`/`gpt-6`/`o3`/`o4`-style ids — and `applyDiscoveredWire` let that guess win. A Messages-only custom provider therefore persisted every discovered model as a `chat` row, and each probe died with `capability_unsupported`: `htf supports only wire family "messages", got "chat"`. The same class hit chat-only OpenAI-compatible providers, whose `gpt-5.x` ids were routed to a `responses` wire the adapter rejects. A guess is now admitted only when the provider's derived `supportedWireFamilies` contains it, the cross-wire `discoveryPaths?.chat` endpoint fallback is gone, and a sync prunes the superseded `discovered` rows for the ids it resolved — a corrected wire family lands on a new `(model, endpoint)` row, so the stale pair would otherwise survive as a dead route. `ProviderResponse.supportedWireFamilies` exposes the derived set, and the dashboard's Add-Model wire selector is constrained to it instead of re-deriving the rule.
- **CodeBuddy & WorkBuddy**:
  - Replaced per-request random UUID generation for `x-conversation-id` with inbound session preservation (`x-conversation-id`, `x-session-id`, `x-session-affinity`, `x-opencode-session`), preserving upstream conversation continuity and prompt cache reuse.
- **Grok CLI, Muse, Devin, Cursor, Antigravity, and Claude Code ([CC])**:
  - Maintained provider-native wire adaptations, protobuf serialization, and token/quota tracking with high prompt-cache hit rates across production workloads.

- Restored the MiMo flash row to the bundled OpenCode catalog and made a broken alias diagnosable. `opencodeft/mimo-v2.6-flash-free` is live on the shared `/zen/v1` base, but the bundled catalog had stopped declaring it, and `seedBundledModels` deletes every `builtin` row the catalog no longer declares — so the next boot pruned it and both tenant aliases that address it by name (`mimo-2.6-flash`, and the `fallback-mimo2.6` combo member behind `cb/deepseek-v4.1-flash` and `workbuddy/deepseek-v4.1-flash`) began answering `model_not_found`, which reads like a typo in the client's own request. The row is back with its authoritative models.dev metadata (200k context, 32k output, free, text/image/document/audio input, reasoning), and `model_not_found` now carries the post-alias/combo target in both its message and `details.resolved_models`, so the missing target is visible instead of hidden behind the alias name. A catalog test pins the row and a routing test pins the diagnostic.

- OpenCode tier limits and pricing now resolve from the committed models.dev snapshot instead of hardcoded numbers. Every `defineModel` row in the three OpenCode catalogs carried explicit `ctx`/`out`, which silently overrode `modelsDevCatalog.resolve()`, and fourteen of them disagreed with the snapshot this repository already ships: `mimo-v2.5-free` claimed 512k/64k against 200k/32k, `nemotron-3-ultra-free` 128k/32k against 1M/128k, `deepseek-v4-flash` 128k/32k against 1M/384k, and `big-pickle` an output limit double the real one. The overstated direction is the dangerous one — the gateway admits a request the upstream then rejects — while the understated rows silently capped what the model could serve. Rows the snapshot covers now pass `providerId` and declare no limits, so the snapshot is the single source; the three rows newer than it keep explicit limits, and the MiMo row pins `free` so its cost resolves to zero instead of an unknown fallback. A catalog test now fails on any row whose limits disagree with the snapshot, verified by reintroducing the old `big-pickle` output limit.

### Dashboard & observability
- Usage request telemetry now persists the client-facing HTTP status as metadata. The Requests
  panel has clickable 200/499/503 filters with period-wide counts; 499 cancellations are a
  separate sub-count, not an error, while failed and truncated requests remain errors. Breakdown
  now sits left of Traffic. Payload-body capture defaults off (metadata remains stored), and
  metadata retention defaults to 30 days via `LIANROUTER_TELEMETRY_RETENTION_DAYS`. Previously
  the Usage page offered `7d`/`30d`/`all` while telemetry was pruned after 3 days, so long-window
  totals were silently capped and could shrink as older rows were pruned.

- **Quota Management can now redeem Codex and Claude saved rate-limit resets, and every
  attempt is logged as account health activity.** Both providers keep a small pool of
  "reset credits" that lift a spent window before its natural reset, and both are reachable
  from the account's own credential: Codex through
  `GET/POST /wham/rate-limit-reset-credits[/consume]` (the consume body carries a
  `redeem_request_id` idempotency key, so a retry cannot double-spend), Claude through
  `GET /api/oauth/usage?cedar_ember=1&skip_spend=1` — falling back to the Juniper
  `at_wall=1` session reset — plus `POST /api/organizations/:orgId/reset_rate_limits` with a
  `cedar_ember` grant (`{ program, grant_id, request_id }`) or `{ program: "juniper_tide" }`.
  The card reads the account's live inventory from a dedicated `GET /accounts/:id/resets`
  rather than mirroring a count onto the quota payload, because Claude's usage body leaves the
  `cedar_ember` block `null` until the probe asks for it — a mirrored count would silently read
  zero. The Zap action opens a per-account table listing every credit with its **status, title,
  granted-at, and expiry**, each with its own **Use** button (the backend still auto-selects the
  soonest-expiring credit when none is named, since credits are perishable and expiry order
  maximizes the bank's value). The provider set is one shared predicate
  (`supportsAccountReset`) so the button and the route agree, and both provider User-Agents come
  from the existing authorities — `getCodexVersion()` (`codex_cli_rs/<version>`) and
  `CLAUDE_CODE_USER_AGENT` (`claude-cli/<version> (external, cli)`) — so the reset calls never
  carry a hardcoded version that drifts from what dispatch sends. A successful redemption
  also repairs the account in place: `consecutiveFailures` resets to 0, `cooldownUntil` clears,
  and `status` returns to `active`, so the account rejoins dispatch rotation immediately
  instead of waiting out a cooldown that no longer reflects reality. Success and failure both
  write a `health_events` row (reason `Rate limit reset consumed …` or
  `Rate limit reset failed: [code] …`), so the outcome lands in the account's existing Health &
  Error Log modal rather than a separate surface. `listAccountResetCredits` and
  `consumeAccountResetCredit` live in `src/providers/operations/account-reset-service.ts`.
- Dashboard polish pass: mobile pull-to-refresh on scrollable routes, SSE-driven live views
  (in-flight, pools, logs) that stay fresh without a manual reload, provider toasts on mutations,
  custom-provider model wire types constrained to the families the backend resolves for that
  provider, the API-format
  selector hidden for Anthropic-compatible providers, Usage breakdown rows rendered without a
  fail column, and Studio's `web_search` tool removed (web-fetch only).
- A client-cancelled request no longer reports as an unexplained gateway failure. Telemetry labelled every non-`GatewayError` abort `unknown_error` with origin `lianrouter`, so a request the client simply hung up on (TTFB 9.15 s, no content delta ever, disconnect at ~119 s) rendered in Usage as `499 · "the upstream failure could not be classified"` — blaming the gateway for an ordinary cancel. `classifyTerminalCategory()` now reads the abort signal behind the failure: a `TimeoutError` deadline reason becomes `deadline_exceeded`, a `GatewayError` reason (stall watchdog) keeps its code, any other aborted signal becomes `transport_closed` ("request was cancelled by client"), and only a failure with no abort behind it stays `unknown_error`. The streaming and attempt-loop paths both use it, pinned by five regression tests. Separately, the operator-facing effect of model aliases is now documented (`TRANSPORT.md` planning, `CONSOLE.md` routing): `requested_model` keeps the client-facing name while the provider columns show the resolved target, so a row like `claude-opus-5` served by `opencodeft` is an alias or CLI mapping working as configured.

- Added a **Client IP** breakdown to the Usage page. The backend gained a `client_ip` dimension that groups telemetry by stored address and masks on read through the same fail-closed gate as the request list (`privacyMode !== "full"`); because masking can collapse two hosts into one display name, rows sharing a masked name are re-aggregated so the operator never sees two indistinguishable rows or understated totals. The dimension list is one runtime tuple (`USAGE_DIMENSIONS`) read by the route table, the operations validator, and the dashboard union — the four hand-written `by-<dimension>` routes became one parametric `/system/usage/by-:dimension`, so adding a dimension can no longer reach one layer and miss another.
- Each breakdown row now reports hits, successes, and failures, with the card subtitle totalling them across the group. Previously a row showed only a request count and the failure count was computed but never surfaced.
- Fixed the Usage breakdown tab not switching. The page keeps its view state in the URL and re-renders on its own every 10s (four queries carry `refetchInterval`), so a handler that built its `URLSearchParams` from the `searchParams` of an earlier render could write that stale snapshot back and revert a sibling parameter — a click set `dim` and a concurrent update from an older closure restored the previous value. Parameter updates now go through React Router's functional form via a tested `withParam` helper, so only the intended key changes.

- **Usage & Metrics**:
  - Aligned "Cached tokens" metrics to aggregate total input tokens covered by cache hits (`inputTokens` where `cachedInputTokens > 0`), ensuring consistent cache efficiency visibility across summary cards and breakdowns.
  - Corrected request table display to format cache as `{cached} / {input}` tokens.
  - Removed deprecated error summary cards in favor of focused capacity and throughput metrics.
  - Upgraded Requests table with 50-entry initial capacity, auto-paging dynamic scroll loading (+50 per page up to 500), and transient highlight animations for newly completed requests.
  - Added privacy masking toggle ("Mask" / "Mysterious") replacing provider labels and truncating model slugs while retaining full tooltips on hover.
  - Refined in-flight request indicators and status pills to use clean, accessible typography without distraction.
- **Branding & Layout**:
  - Replaced the placeholder "C" icon in the dashboard sidebar with the official LianRouter branding asset (`favicon_love.webp` with fallback and Customization overrides).
  - Expanded request detail drawer on mobile viewports (`max-width: 640px`) to a full-screen sheet, eliminating awkward top spacing.

### Security, database & migrations

- Telemetry now records **which layer** failed, beside the error code. `errorCategory` alone could not separate the gateway's own failures from an upstream's: `invalid_request` is written both when the caller's body is malformed and when the provider rejects a well-formed body, so an operator triaging a spike could not tell whether to look at the router or at the provider. `telemetry_events.error_origin` (`lianrouter` | `upstream` | `network`) is written from the `GatewayError`'s own origin at every dispatch and ingress failure site, and the Usage drawer prefixes the layer onto the message. Existing databases converge with the hand-run idempotent DDL in `drizzle/migrations/manual/0006_add_telemetry_error_origin.sql`; rows written before it read as unknown.
- Every non-`active` account classification now carries a `retryAt`. `sweepExpiredCooldowns` selects on `cooldownUntil IS NOT NULL`, so the `degraded` classifications — 5xx, timeout, and unclassified failures — which set `retryAt: null` were **never swept back**: the account stayed unroutable until an operator restored it by hand. A new 1-minute budget covers the unclassified case.
- The console now shows per-model backoffs. A throttle with a `modelId` cools the (account, model) pair through `modelCooldowns` rather than the account, so the account stays usable for every other model — but that map was never sent to the console, so the table read `Active` for an account whose requests for a throttled model were all being routed away. `ProviderAccountResponse.modelCooldowns` carries the still-live deadlines (expired ones dropped) and the account badge reports them.
- Added the thirteen `GatewayErrorCode` values that had no dashboard label, so they render a sentence instead of a mechanical underscore-to-space of the raw code.

- Single consolidated database baseline migration (`drizzle/migrations/0000_baseline.sql`) verified against strict integrity contracts.
- Dropped deprecated `filter_rules` table and columns cleanly from PostgreSQL persistence and schema definitions.
- Dropped the unused `network_pools.degraded_since` column from `schema.ts` and the baseline; existing databases converge with the hand-run idempotent DDL in `drizzle/migrations/manual/0004_drop_degraded_since_column.sql`.
- Strict CSP, frame ancestry protection, and HMAC-backed API credential validation on all ingress routes.

### Test infrastructure & documentation

- `test/helpers/db-gate.ts` now routes as well as gates. It previously only
  decided *whether* DB suites ran (on `LIANROUTER_TEST_DATABASE_URL`) while
  `getDb()` resolved `DATABASE_URL`, so a developer whose two URLs pointed at
  different databases ran the suites against their working database and left
  test fixtures there. Setting the isolated URL now rewrites `DATABASE_URL`
  before any pool is opened; CI was unaffected because it already set both.
- `test/console/quota/account-quota.test.ts` registered its `afterEach` /
  `afterAll` cleanup inside the first of its two `dbDescribe` blocks while
  both appended to the same module-scope id arrays, so the second block's
  global accounts were never deleted and accumulated a few rows per run. The
  hooks moved to file scope.
- One layer doc per top-level `src/` folder, covering its whole subtree; the
  twenty per-subfolder docs were merged into their parents and deleted. Each
  doc is named for its layer in caps (`src/console/CONSOLE.md`,
  `src/providers/PROVIDERS.md`, `src/transport/TRANSPORT.md`,
  `src/network/NETWORK.md`) so no two share a basename — only the repo-root
  `README.md` and `dashboard/README.md` keep the `README.md` name. The
  architecture map, contributor guide, agent contract, and develop skill now
  describe the one-doc-per-folder rule.
