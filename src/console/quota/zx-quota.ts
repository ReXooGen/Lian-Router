import { createHash, randomUUID } from "node:crypto";
import { t, type Elysia } from "elysia";
import { canonicalClientIpKey } from "../../security/ip-boundary";
import { startZxManualBrowserLogin, type ZxBrowserEntry, type ZxManualBrowserFlow, type ZxBrowserInput, type ZxBrowserStatus } from "../../providers/integrations/zx/zx-browser-login";
import { startZxManualBrowserRenew, type ZxRenewBrowserFlow, type ZxRenewBrowserStatus, type ZxRenewTarget } from "../../providers/integrations/zx/zx-browser-renew";
import { and, eq, sql } from "drizzle-orm";
import { requireTenantScope } from "../shared/errors";
import type { ConsoleAccessResolver } from "../auth/access";
import type { ProviderCatalogStore } from "../providers/catalog/contracts";
import type { LianRouterDatabase } from "../../persistence/postgres";
import { consoleSettings, providerAccounts } from "../../persistence/schema";
import { readZxProfile, readZxCheckinState, claimZxCheckin, readZxQuotaSummary, readZxQuotaPerUnit, listZxTokens, createZxToken, deleteZxToken, readZxWebProfile, zxProfilesMatch, readZxExchangeState, exchangeZxPoints, probeZxWebCookie, type ZxProfile } from "../../providers/integrations/zx/zx-session";
import type { ZxVendorSessionResponse, ZxVendorSessionStore } from "../../providers/integrations/zx/zx-vendor-session-store";
import { bumpSettingsRevision } from "../../persistence/tenant-preferences";
import { runZxAutoClaim } from "../../workers/zx-auto-claim";

export interface ZxQuotaRouteDeps {
  readonly db: LianRouterDatabase;
  readonly accessResolver: ConsoleAccessResolver;
  readonly sessions: ZxVendorSessionStore;
  readonly providerAccounts: Pick<ProviderCatalogStore, "createZxKeyAccount" | "syncAccountModels">;
  readonly fetcher?: typeof fetch;
  readonly invalidateRoutes?: () => Promise<unknown>;
  readonly resolvePeerAddress?: (request: Request) => string | null;
  readonly browserAvailable?: boolean;
  readonly allowRemoteBrowser?: boolean;
}

function bad(set: { status?: number | string }, status: number, code: string, error: string) {
  set.status = status;
  return { error, code };
}
function cookieValue(value: string): string | null {
  const cookie = value.trim();
  if (!cookie || cookie.length > 8192 || /[\u0000-\u001f\u007f;]/.test(cookie)) return null;
  return cookie;
}

interface ZxLoginFlowRecord {
  readonly id: string; readonly tenantId: string; readonly principal: string; readonly expiresAt: number;
  readonly entry: ZxBrowserEntry;
  status: ZxBrowserStatus; errorCode?: string; session?: ZxVendorSessionResponse;
  browser?: ZxManualBrowserFlow;
}
interface ZxRenewFlowRecord {
  readonly id: string; readonly tenantId: string; readonly principal: string; readonly expiresAt: number;
  readonly sessionId: string; readonly target: ZxRenewTarget;
  status: ZxRenewBrowserStatus; errorCode?: string;
  browser?: ZxRenewBrowserFlow;
}
const zxLoginFlows = new Map<string, ZxLoginFlowRecord>();
const zxRenewFlows = new Map<string, ZxRenewFlowRecord>();
const ZX_LOGIN_FLOW_TTL_MS = 15 * 60_000;
const MAX_ZX_LOGIN_FLOWS = 100;
function pruneZxLoginFlows(now: number): void {
  for (const [id, flow] of zxLoginFlows) {
    if (flow.expiresAt > now) continue;
    zxLoginFlows.delete(id);
    void flow.browser?.cancel();
  }
  for (const [id, flow] of zxRenewFlows) {
    if (flow.expiresAt > now) continue;
    zxRenewFlows.delete(id);
    void flow.browser?.cancel();
  }
}
function isLoopback(address: string | null): boolean {
  const key = address === null ? undefined : canonicalClientIpKey(address);
  return key === "v6:00000000000000000000000000000001" || (key?.startsWith("v4:") === true && (Number(key.slice(3)) >>> 24) === 127);
}
function zxFlowAccess(deps: ZxQuotaRouteDeps, request: Request, flow?: { readonly tenantId: string; readonly principal: string }) {
  const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
  if (!access.admissionIdentity) return null;
  const local = isLoopback(deps.resolvePeerAddress?.(request) ?? null);
  if (!local && deps.allowRemoteBrowser !== true) return null;
  if (flow && (flow.tenantId !== access.tenantId || flow.principal !== access.admissionIdentity)) return null;
  return access;
}
/** Reuses a stored session for the same 12ZX account so a browser login never duplicates a row. */
export function matchZxStoredSession(
  sessions: readonly ZxVendorSessionResponse[],
  profile: Pick<ZxProfile, "username" | "email">,
): ZxVendorSessionResponse | null {
  const byUsername = sessions.find(session => session.username === profile.username);
  if (byUsername) return byUsername;
  const email = profile.email?.trim().toLowerCase();
  if (!email) return null;
  return sessions.find(session => session.email?.trim().toLowerCase() === email) ?? null;
}
function zxFlowDto(flow: ZxLoginFlowRecord) {
  return { flowId: flow.id, status: flow.status, entry: flow.entry, expiresAt: new Date(flow.expiresAt).toISOString(), ...(flow.errorCode ? { errorCode: flow.errorCode } : {}), ...(flow.session ? { session: flow.session } : {}) };
}
function zxRenewFlowDto(flow: ZxRenewFlowRecord) {
  return { flowId: flow.id, status: flow.status, expiresAt: new Date(flow.expiresAt).toISOString(), sessionId: flow.sessionId, target: flow.target, ...(flow.errorCode ? { errorCode: flow.errorCode } : {}) };
}
function validateZxBrowserInput(value: unknown): ZxBrowserInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid browser input");
  const item = value as Record<string, unknown>;
  if (item.type === "click" && Number.isInteger(item.x) && Number.isInteger(item.y) && typeof item.x === "number" && typeof item.y === "number" && item.x >= 0 && item.y >= 0 && item.x <= 1920 && item.y <= 1080) return { type: "click", x: item.x, y: item.y };
  if (item.type === "text" && typeof item.text === "string" && item.text.length > 0 && item.text.length <= 1024) return { type: "text", text: item.text };
  if (item.type === "key" && typeof item.key === "string" && ["Tab", "Enter", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space"].includes(item.key)) return { type: "key", key: item.key };
  throw new Error("Unsupported browser input");
}
export function registerZxQuotaRoutes(app: Elysia, deps: ZxQuotaRouteDeps): void {
  const fetcher = deps.fetcher ?? fetch;
  const loginBase = "/quota/zx-login-flows";
  app.get(`${loginBase}/capabilities`, ({ request, set }) => {
    const access = deps.accessResolver(request);
    if (!access || access.tenantId === null || !access.scopes.includes("dashboard:write")) return bad(set, 401, "unauthorized", "Dashboard write access required");
    const localOnly = isLoopback(deps.resolvePeerAddress?.(request) ?? null);
    return { browserAvailable: deps.browserAvailable === true, localOnly, remoteBrowserEnabled: deps.allowRemoteBrowser === true };
  });
  app.post(loginBase, async ({ request, set, body }) => {
    const access = zxFlowAccess(deps, request);
    if (!access) return bad(set, 403, "loopback_required", "Browser login must be opened locally or enabled for remote access");
    if (deps.browserAvailable !== true) return bad(set, 409, "browser_unavailable", "No browser is available on the 12ZX gateway host");
    const rawEntry = (body as { readonly entry?: unknown } | undefined)?.entry;
    if (rawEntry !== undefined && rawEntry !== "login" && rawEntry !== "register") return bad(set, 400, "invalid_entry", "Browser entry must be login or register");
    const entry: ZxBrowserEntry = rawEntry === "register" ? "register" : "login";
    pruneZxLoginFlows(Date.now());
    if (zxLoginFlows.size >= MAX_ZX_LOGIN_FLOWS) return bad(set, 429, "too_many_flows", "Too many active 12ZX login flows");
    const id = randomUUID();
    const flow: ZxLoginFlowRecord = { id, tenantId: access.tenantId, principal: access.admissionIdentity!, expiresAt: Date.now() + ZX_LOGIN_FLOW_TTL_MS, status: "starting", entry };
    const allowBrowserInteraction = deps.allowRemoteBrowser === true || isLoopback(deps.resolvePeerAddress?.(request) ?? null);
    const browser = startZxManualBrowserLogin({ entry, remoteInteractionAllowed: () => Date.now() < flow.expiresAt && allowBrowserInteraction, onStatus: (status: ZxBrowserStatus) => { flow.status = status; } });
    flow.browser = browser;
    zxLoginFlows.set(id, flow);
    void browser.result.then(async result => {
      if (!result.ok) { flow.status = result.code === "cancelled" ? "cancelled" : "failed"; flow.errorCode = result.code; return; }
      try {
        const profile = await readZxProfile(result.session.accessToken, fetcher);
        let webUserId: string | null = null;
        let cookie = result.session.webCookie;
        if (cookie) {
          try {
            const web = await readZxWebProfile(cookie, fetcher);
            if (!zxProfilesMatch(profile, web)) { cookie = null; webUserId = null; }
            else webUserId = web.userId;
          }
          catch { cookie = null; webUserId = null; }
        }
        const stored = matchZxStoredSession(await deps.sessions.list(flow.tenantId), profile);
        if (stored && cookie && webUserId) {
          await deps.sessions.setWebCookie(flow.tenantId, stored.id, cookie, webUserId);
          flow.session = { ...stored, hasWebCookie: true };
        } else {
          flow.session = await deps.sessions.save(flow.tenantId, profile, result.session.accessToken, cookie, webUserId);
        }
        flow.status = "captured";
      } catch { flow.status = "failed"; flow.errorCode = "session_invalid"; }
    }).catch(() => { flow.status = "failed"; flow.errorCode = "browser_error"; });
    return { flowId: id, status: "starting", entry, expiresAt: new Date(flow.expiresAt).toISOString(), browserAvailable: true };
  });
  app.get(`${loginBase}/:flowId`, ({ request, params, set }) => {
    pruneZxLoginFlows(Date.now());
    const flow = zxLoginFlows.get(params.flowId);
    if (!flow || !zxFlowAccess(deps, request, flow)) return bad(set, 404, "not_found", "Login flow not found");
    return zxFlowDto(flow);
  });
  app.get(`${loginBase}/:flowId/browser/frame`, async ({ request, params, set }) => {
    const flow = zxLoginFlows.get(params.flowId);
    if (!flow || flow.expiresAt <= Date.now() || !zxFlowAccess(deps, request, flow) || !flow.browser) return bad(set, 404, "not_found", "Login flow not found");
    try { return await flow.browser.frame(); } catch { return bad(set, 409, "browser_unavailable", "Browser frame is unavailable"); }
  });
  app.post(`${loginBase}/:flowId/browser/input`, { body: t.Object({ type: t.String(), x: t.Optional(t.Number()), y: t.Optional(t.Number()), text: t.Optional(t.String({ maxLength: 1024 })), key: t.Optional(t.String()) }) }, async ({ request, params, body, set }) => {
    const flow = zxLoginFlows.get(params.flowId);
    if (!flow || flow.expiresAt <= Date.now() || !zxFlowAccess(deps, request, flow) || !flow.browser) return bad(set, 404, "not_found", "Login flow not found");
    try {
      const action = validateZxBrowserInput(body);
      await flow.browser.input(action);
      return { ok: true };
    } catch { return bad(set, 400, "invalid_browser_input", "Browser input was rejected"); }
  });
  app.delete(`${loginBase}/:flowId`, async ({ request, params, set }) => {
    const flow = zxLoginFlows.get(params.flowId);
    if (!flow || !zxFlowAccess(deps, request, flow)) return bad(set, 404, "not_found", "Login flow not found");
    flow.status = "cancelled";
    zxLoginFlows.delete(flow.id);
    void flow.browser?.cancel().catch(() => undefined);
    return { cancelled: true };
  });
  const renewBase = "/quota/zx-renew-flows";
  app.post(renewBase, { body: t.Object({ sessionId: t.String({ minLength: 1 }), target: t.String({ minLength: 1, maxLength: 16 }) }) }, async ({ request, body, set }) => {
    const access = zxFlowAccess(deps, request);
    if (!access) return bad(set, 403, "loopback_required", "Browser renewal must be opened locally or enabled for remote access");
    const target: ZxRenewTarget | null = body.target === "quota" || body.target === "token" ? body.target : null;
    if (target === null) return bad(set, 400, "invalid_target", "Renewal target must be quota or token");
    if (deps.browserAvailable !== true) return bad(set, 409, "browser_unavailable", "No browser is available on the 12ZX gateway host");
    pruneZxLoginFlows(Date.now());
    if (zxRenewFlows.size >= MAX_ZX_LOGIN_FLOWS) return bad(set, 429, "too_many_flows", "Too many active 12ZX renewal flows");
    const session = await deps.sessions.get(access.tenantId, body.sessionId);
    if (!session) return bad(set, 404, "not_found", "12ZX session not found");
    const id = randomUUID();
    const flow: ZxRenewFlowRecord = { id, tenantId: access.tenantId, principal: access.admissionIdentity!, expiresAt: Date.now() + ZX_LOGIN_FLOW_TTL_MS, sessionId: session.id, target, status: "starting" };
    const allowBrowserInteraction = deps.allowRemoteBrowser === true || isLoopback(deps.resolvePeerAddress?.(request) ?? null);
    const browser = startZxManualBrowserRenew({
      accessToken: session.accessToken,
      target,
      remoteInteractionAllowed: () => Date.now() < flow.expiresAt && allowBrowserInteraction,
      onStatus: (status: ZxRenewBrowserStatus) => { flow.status = status; },
    });
    flow.browser = browser;
    zxRenewFlows.set(id, flow);
    void browser.result.then(result => {
      if (!result.ok) flow.errorCode = result.code;
    }).catch(() => { flow.status = "failed"; flow.errorCode = "browser_error"; });
    return { flowId: id, status: "starting", expiresAt: new Date(flow.expiresAt).toISOString(), browserAvailable: true };
  });
  app.get(`${renewBase}/:flowId`, ({ request, params, set }) => {
    pruneZxLoginFlows(Date.now());
    const flow = zxRenewFlows.get(params.flowId);
    if (!flow || !zxFlowAccess(deps, request, flow)) return bad(set, 404, "not_found", "Renewal flow not found");
    return zxRenewFlowDto(flow);
  });
  app.get(`${renewBase}/:flowId/browser/frame`, async ({ request, params, set }) => {
    const flow = zxRenewFlows.get(params.flowId);
    if (!flow || flow.expiresAt <= Date.now() || !zxFlowAccess(deps, request, flow) || !flow.browser) return bad(set, 404, "not_found", "Renewal flow not found");
    try { return await flow.browser.frame(); } catch { return bad(set, 409, "browser_unavailable", "Browser frame is unavailable"); }
  });
  app.post(`${renewBase}/:flowId/browser/input`, { body: t.Object({ type: t.String(), x: t.Optional(t.Number()), y: t.Optional(t.Number()), text: t.Optional(t.String({ maxLength: 1024 })), key: t.Optional(t.String()) }) }, async ({ request, params, body, set }) => {
    const flow = zxRenewFlows.get(params.flowId);
    if (!flow || flow.expiresAt <= Date.now() || !zxFlowAccess(deps, request, flow) || !flow.browser) return bad(set, 404, "not_found", "Renewal flow not found");
    try {
      await flow.browser.input(validateZxBrowserInput(body));
      return { ok: true };
    } catch { return bad(set, 400, "invalid_browser_input", "Browser input was rejected"); }
  });
  app.delete(`${renewBase}/:flowId`, async ({ request, params, set }) => {
    const flow = zxRenewFlows.get(params.flowId);
    if (!flow || !zxFlowAccess(deps, request, flow)) return bad(set, 404, "not_found", "Renewal flow not found");
    flow.status = "cancelled";
    zxRenewFlows.delete(flow.id);
    void flow.browser?.cancel().catch(() => undefined);
    return { cancelled: true };
  });
  app.get("/quota/zx-vendor-sessions", async ({ request }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:read");
    return { sessions: await deps.sessions.list(access.tenantId) };
  });
  app.post("/quota/zx-vendor-sessions", { body: t.Object({ accessToken: t.String({ minLength: 1, maxLength: 4096 }), webCookie: t.Optional(t.String({ maxLength: 8192 })) }) }, async ({ request, body, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const token = body.accessToken.trim();
    try {
      const profile = await readZxProfile(token, fetcher);
      let webCookie: string | null = null;
      let webUserId: string | null = null;
      if (body.webCookie !== undefined && body.webCookie.trim()) {
        webCookie = cookieValue(body.webCookie);
        if (!webCookie) return bad(set, 400, "invalid_cookie", "Invalid 12ZX web cookie");
        const web = await readZxWebProfile(webCookie, fetcher);
        if (!zxProfilesMatch(profile, web)) return bad(set, 409, "session_mismatch", "12ZX API and web sessions must belong to the same account");
        webUserId = web.userId;
      }
      return { session: await deps.sessions.save(access.tenantId, profile, token, webCookie, webUserId) };
    } catch {
      return bad(set, 409, "needs_login", "12ZX token is invalid or expired");
    }
  });
  app.post("/quota/zx-vendor-sessions/:sessionId/web-cookie", { body: t.Object({ webCookie: t.String({ minLength: 1, maxLength: 8192 }) }) }, async ({ request, params, body, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const session = await deps.sessions.get(access.tenantId, params.sessionId);
    if (!session) return bad(set, 404, "not_found", "12ZX session not found");
    const cookie = cookieValue(body.webCookie);
    if (!cookie) return bad(set, 400, "invalid_cookie", "Invalid 12ZX web cookie");
    try {
      const web = await readZxWebProfile(cookie, fetcher);
      const profile = await readZxProfile(session.accessToken, fetcher);
      if (!zxProfilesMatch(profile, web)) return bad(set, 409, "session_mismatch", "12ZX API and web sessions must belong to the same account");
      const webUserId = web.userId;
      await deps.sessions.setWebCookie(access.tenantId, session.id, cookie, webUserId);
      return { linked: true };
    } catch { return bad(set, 409, "needs_login", "12ZX web session is invalid or expired"); }
  });
  app.post("/quota/zx-vendor-sessions/web-cookies", { body: t.Object({ entries: t.Array(t.Object({ webCookie: t.String({ minLength: 1, maxLength: 8192 }) }), { minItems: 1, maxItems: 50 }) }) }, async ({ request, body }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const sessions = await deps.sessions.list(access.tenantId);
    const enriched = (await Promise.all(sessions.map(async session => {
      const secrets = await deps.sessions.get(access.tenantId, session.id);
      if (!secrets) return null;
      try { return { session, profile: await readZxProfile(secrets.accessToken, fetcher) }; }
      catch { return null; }
    }))).filter((item): item is { session: ZxVendorSessionResponse; profile: ZxProfile } => item !== null);
    const seen = new Set<string>();
    const results: { readonly index: number; readonly username: string | null; readonly linked: boolean; readonly code?: string }[] = [];
    for (const [index, entry] of body.entries.entries()) {
      const cookie = cookieValue(entry.webCookie);
      if (!cookie) { results.push({ index, username: null, linked: false, code: "invalid_cookie" }); continue; }
      const key = createHash("sha256").update(cookie).digest("hex");
      if (seen.has(key)) { results.push({ index, username: null, linked: false, code: "duplicate_cookie" }); continue; }
      seen.add(key);
      let web: Awaited<ReturnType<typeof readZxWebProfile>>;
      try { web = await readZxWebProfile(cookie, fetcher); }
      catch { results.push({ index, username: null, linked: false, code: "invalid_cookie" }); continue; }
      const match = enriched.find(item => zxProfilesMatch(item.profile, web));
      const alreadyLinked = match !== undefined && enriched.some(item => item.session.hasWebCookie && item.session.id === match.session.id);
      if (!match) { results.push({ index, username: null, linked: false, code: "no_matching_session" }); continue; }
      await deps.sessions.setWebCookie(access.tenantId, match.session.id, cookie, web.userId);
      results.push({ index, username: match.session.username, linked: true, ...(alreadyLinked ? { code: "replaced" } : {}) });
    }
    return { results };
  });
  app.delete("/quota/zx-vendor-sessions/:sessionId", async ({ request, params, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    if (!await deps.sessions.delete(access.tenantId, params.sessionId)) return bad(set, 404, "not_found", "12ZX session not found");
    return { deleted: true };
  });
  app.get("/quota/zx-balance", async ({ request }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:read");
    const [sessions, quotaPerUnit] = await Promise.all([
      deps.sessions.list(access.tenantId),
      readZxQuotaPerUnit(fetcher).catch(() => null),
    ]);
    const rows = await Promise.all(sessions.map(async session => {
      const secrets = await deps.sessions.get(access.tenantId, session.id);
      if (!secrets) return { session, available: false, error: "Session unavailable" };
      try {
        const [profile, checkin, quota, tokens] = await Promise.all([
          readZxProfile(secrets.accessToken, fetcher), readZxCheckinState(secrets.accessToken, fetcher),
          readZxQuotaSummary(secrets.accessToken, fetcher), listZxTokens(secrets.accessToken, fetcher),
        ]);
        // The web cookie dies on its own, so probe it instead of trusting "ciphertext present".
        const web = secrets.webCookie ? await probeZxWebCookie(secrets.webCookie, fetcher, secrets.email) : null;
        if (web) void deps.sessions.markWebCookieState(access.tenantId, session.id, web.state).catch(() => undefined);
        const exchange = secrets.webCookie && web?.state === "valid"
          ? await readZxExchangeState(secrets.webCookie, fetcher).catch(() => null)
          : null;
        return { session: { ...session, webCookieState: web?.state ?? "unknown" }, available: true, profile, checkin, quota, tokens, exchange };
      } catch { return { session, available: false, error: "12ZX session expired; sign in again" }; }
    }));
    return { sessions: rows, quotaPerUnit };

  });
  app.post("/quota/zx-checkin", { body: t.Object({ sessionId: t.String({ minLength: 1 }) }) }, async ({ request, body, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const session = await deps.sessions.get(access.tenantId, body.sessionId);
    if (!session) return bad(set, 404, "not_found", "12ZX session not found");
    try {
      const state = await readZxCheckinState(session.accessToken, fetcher);
      if (!state.enabled) return bad(set, 409, "checkin_unavailable", "12ZX check-in is unavailable");
      if (state.claimedToday) return { claimed: false, alreadyClaimed: true };
      return { claimed: true, result: await claimZxCheckin(session.accessToken, fetcher) };
    } catch { return bad(set, 502, "upstream_error", "12ZX check-in failed"); }
  });
  app.get("/quota/zx-auto-claim", async ({ request }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:read");
    const [row] = await deps.db.select({ preferences: consoleSettings.preferences }).from(consoleSettings).where(eq(consoleSettings.tenantId, access.tenantId)).limit(1);
    return { enabled: row?.preferences?.zxAutoClaim === true };
  });
  app.post("/quota/zx-auto-claim", { body: t.Object({ enabled: t.Boolean() }) }, async ({ request, body }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const patch = JSON.stringify({ zxAutoClaim: body.enabled });
    await deps.db.insert(consoleSettings).values({ tenantId: access.tenantId, preferences: { zxAutoClaim: body.enabled }, updatedAt: new Date() })
      .onConflictDoUpdate({ target: consoleSettings.tenantId, set: { preferences: sql`${consoleSettings.preferences} || ${patch}::jsonb`, updatedAt: new Date() } });
    bumpSettingsRevision();
    if (body.enabled) void runZxAutoClaim(deps.db, fetcher);
    return { enabled: body.enabled };
  });
  app.post("/quota/zx-tokens", { body: t.Object({ sessionId: t.String({ minLength: 1 }), name: t.String({ maxLength: 100 }), expiresInHours: t.Integer({ minimum: 1, maximum: 24 }) }) }, async ({ request, body, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const session = await deps.sessions.get(access.tenantId, body.sessionId);
    if (!session) return bad(set, 404, "not_found", "12ZX session not found");
    try {
      const requestedName = body.name.trim() || randomUUID().replaceAll("-", "").slice(0, 12);
      const created = await createZxToken(session.accessToken, { name: requestedName, expiresInHours: body.expiresInHours }, fetcher);
      const secret = created.key.startsWith("sk-") ? created.key : `sk-${created.key}`;
      if (!deps.providerAccounts.createZxKeyAccount) throw new Error("ZX account storage is unavailable");
      let account;
      try {
        account = await deps.providerAccounts.createZxKeyAccount(access.tenantId, {
          credentialKind: "api_key", secret, label: requestedName, zxVendorSessionId: session.id, vendorKeyId: created.id,
        });
      } catch (error) {
        await deleteZxToken(created.id, session.accessToken, fetcher).catch(() => undefined);
        throw error;
      }
      void deps.providerAccounts.syncAccountModels(access.tenantId, "zx", account.id).catch(() => undefined);
      void deps.invalidateRoutes?.();
      return { account, token: { id: created.id, name: requestedName, expiresAt: created.expiresAt, keyPreview: `${secret.slice(0, 7)}…${secret.slice(-4)}` } };
    } catch { return bad(set, 502, "upstream_error", "12ZX API key creation failed"); }
  });
  app.delete("/quota/zx-tokens/:sessionId/:tokenId", async ({ request, params, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const session = await deps.sessions.get(access.tenantId, params.sessionId);
    if (!session) return bad(set, 404, "not_found", "12ZX session not found");
    try {
      const tokens = await listZxTokens(session.accessToken, fetcher);
      if (!tokens.some(token => token.id === params.tokenId)) return bad(set, 404, "not_found", "12ZX API key not found");
      await deleteZxToken(params.tokenId, session.accessToken, fetcher);
      const [account] = await deps.db.select({ id: providerAccounts.id }).from(providerAccounts).where(and(eq(providerAccounts.providerId, "zx"), eq(providerAccounts.tenantId, access.tenantId), eq(providerAccounts.zxVendorSessionId, session.id), eq(providerAccounts.vendorKeyId, params.tokenId))).limit(1);
      if (account) await deps.db.delete(providerAccounts).where(eq(providerAccounts.id, account.id));
      void deps.invalidateRoutes?.();
      return { deleted: true };
    } catch { return bad(set, 502, "upstream_error", "12ZX API key deletion failed"); }
  });
  app.post("/quota/zx-exchange", { body: t.Object({ sessionId: t.String({ minLength: 1 }), points: t.Integer({ minimum: 1, maximum: 100000 }) }) }, async ({ request, body, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const session = await deps.sessions.get(access.tenantId, body.sessionId);
    if (!session) return bad(set, 404, "not_found", "12ZX session not found");
    if (!session.webCookie || !session.webUserId) return bad(set, 409, "needs_web_session", "Link a signed-in 12ZX web session before exchange");
    try {
      const web = await probeZxWebCookie(session.webCookie, fetcher, session.email);
      if (web.state !== "valid") {
        await deps.sessions.markWebCookieState(access.tenantId, session.id, "expired").catch(() => undefined);
        return bad(set, 409, "web_session_expired", "The stored www.12zx.net session expired; link the cookie again before converting points");
      }
      const state = await readZxExchangeState(session.webCookie, fetcher);
      const offer = state.offers.find(item => item.id === "public-ai" && item.enabled);
      if (!offer) return bad(set, 409, "exchange_unavailable", "The public AI exchange is unavailable");
      if (state.level < offer.minimumLevel) return bad(set, 409, "level_too_low", "Account level is below the public AI exchange requirement");
      if (body.points > state.available) return bad(set, 409, "insufficient_points", "Requested points exceed the available balance");
      const result = await exchangeZxPoints(session.webCookie, { userId: session.webUserId, points: body.points, units: body.points * offer.rate, requestId: randomUUID() }, fetcher);
      return { result };
    } catch { return bad(set, 502, "upstream_error", "12ZX exchange failed"); }
  });
}
