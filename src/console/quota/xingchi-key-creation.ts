import { Elysia } from "elysia";
import { randomBytes } from "node:crypto";
import { canonicalClientIpKey, canonicalBlockTarget } from "../../security/ip-boundary";
import { ConsoleDomainError, requireTenantScope } from "../shared/errors";
import { listXingchiImportCandidates, importXingchiKeys, isXingchiKeyImportBusy, lockXingchiSession, unlockXingchiSession, validateXingchiKeyImportRequest } from "./xingchi-key-import";
import type { XingchiKeyCreationMode, XingchiRegistrationRequest } from "./xingchi-key-creation-contracts";
import type { ConsoleAccessResolver } from "../auth/access";
import type { AuditRecorder } from "../auth/service";
import type { AccessDecision } from "../../security/access-control";
import { normalizeXingchiVendorId, sanitizeXingchiVendorGroupName, type CreateProviderAccountRequest, type ProviderAccountResponse, type ProviderCatalogStore } from "../providers/catalog/contracts";
import { validateAccessToken } from "../../providers/integrations/xingchi/xingchi-link";
import { startManualBrowserLogin, type XingchiManualBrowserFrame, type XingchiManualBrowserInput, type XingchiManualBrowserSession } from "../../providers/integrations/xingchi/xingchi-browser-login";
import type { XingchiVendorSessionResponse, XingchiVendorSessionStore } from "../../providers/integrations/xingchi/xingchi-vendor-session-store";
import { XINGCHI_TELEGRAM_REFERRAL_URL } from "../../providers/integrations/xingchi/xingchi-onboarding-config";
import type {
  XingchiKeyCreateRequest,
  XingchiKeyCreationCategoryId,
  XingchiKeyCreationFlow,
  XingchiKeyCreationGroup,
  XingchiKeyCreationOptions,
  XingchiKeyCreationStatus,
} from "./xingchi-key-creation-contracts";

const API = "https://xingchiapi.com/api/v1";
const FLOW_TTL_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_FLOWS = 100;
const CATEGORIES: readonly XingchiKeyCreationCategoryId[] = ["anthropic", "openai", "chinese_ai", "other"];

type Owner = { readonly tenantId: string; readonly principal: string; readonly access: AccessDecision };
type Session = { readonly email: string; readonly accessToken: string; readonly vendorSessionId: string };
export interface XingchiKeyCreationDependencies {
  readonly accessResolver: ConsoleAccessResolver;
  readonly resolvePeerAddress: (request: Request) => string | null;
  readonly browserAvailable: boolean;
  readonly allowRemoteBrowser?: boolean;
  readonly browser?: {
    start(options: {
      readonly registration?: XingchiRegistrationRequest;
      readonly onSession: (session: XingchiManualBrowserSession) => void | Promise<void>;
      readonly onStatus: (status: string) => void;
    }): Promise<{ cancel(): Promise<void>; frame?: () => Promise<XingchiManualBrowserFrame>; input?: (action: XingchiManualBrowserInput) => Promise<void> }>;
  };
  readonly fetcher?: typeof fetch;
  readonly providerAccounts: Pick<ProviderCatalogStore, "createAccount" | "createXingchiKeyAccount" | "reconcileXingchiKeyMetadata">;
  readonly vendorSessions: XingchiVendorSessionStore;
  readonly providerCatalog?: Pick<ProviderCatalogStore, "get">;
  /**
   * Discovers the models a freshly imported key can serve.
   *
   * The `models` table is authoritative for routing, so a key with no catalog
   * rows answers `model_not_found` to every request — the operator has to find
   * and press "Fetch models" before the first prompt works. Import is the one
   * moment the credential is already in hand, so it is the right place to seed
   * the catalog. Absent in tests and on stores that cannot probe.
   */
  readonly syncProviderModels?: (tenantId: string, providerId: string) => Promise<{ synced: number }>;
  readonly auditRecorder?: Pick<AuditRecorder, "record">;
  readonly snapshotInvalidator?: { invalidate(): Promise<number> | number };
  readonly now?: () => number;
}
interface Flow {
  readonly id: string;
  readonly owner: Owner;
  readonly expiresAt: number;
  status: XingchiKeyCreationStatus;
  mode: XingchiKeyCreationMode;
  reconnectSessionId?: string;
  vendorSession?: XingchiVendorSessionResponse;
  session?: Session | undefined;
  accountEmail?: string;
  account?: ProviderAccountResponse;
  errorCode?: string;
  errorMessage?: string;
  browser?: { cancel(): Promise<void>; frame?: () => Promise<XingchiManualBrowserFrame>; input?: (action: XingchiManualBrowserInput) => Promise<void> };
  remoteBrowserFlow: boolean;
  browserOperation: Promise<void> | null;
  groups?: readonly XingchiKeyCreationGroup[];
  createPromise?: Promise<Response> | undefined;
  cancelRequested: boolean;
  timer: NodeJS.Timeout;
}
const flows = new Map<string, Flow>();

function isLoopback(address: string | null): boolean {
  const key = address === null ? undefined : canonicalClientIpKey(address);
  if (key === "v6:00000000000000000000000000000001") return true;
  return key?.startsWith("v4:") === true && (Number(key.slice(3)) >>> 24) === 127;
}
function tenantOwnerFor(deps: XingchiKeyCreationDependencies, request: Request): Owner {
  const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
  if (!access.admissionIdentity) throw new ConsoleDomainError("forbidden", 403, "Console identity is required");
  return { tenantId: access.tenantId, principal: access.admissionIdentity, access };
}
function ownerFor(deps: XingchiKeyCreationDependencies, request: Request, browserFlow = false): Owner {
  const access = deps.accessResolver(request);
  if (!access || access.tenantId === null || !access.admissionIdentity || !access.scopes.includes("dashboard:write")) {
    throw new ConsoleDomainError("forbidden", 403, "Dashboard write access is required");
  }
  if (!isLoopback(deps.resolvePeerAddress(request)) && !(browserFlow && deps.allowRemoteBrowser === true)) throw new ConsoleDomainError("loopback_required", 403, "This operation is available only on the local device");
  return { tenantId: access.tenantId, principal: access.admissionIdentity, access };
}
function flowFor(deps: XingchiKeyCreationDependencies, request: Request, id: string): Flow {
  const flow = flows.get(id);
  const owner = flow?.mode === "saved_session" ? tenantOwnerFor(deps, request) : ownerFor(deps, request, flow?.remoteBrowserFlow === true);
  if (!flow || flow.owner.tenantId !== owner.tenantId || flow.owner.principal !== owner.principal) {
    throw new ConsoleDomainError("not_found", 404, "Flow not found");
  }
  expireFlow(flow, deps.now?.() ?? Date.now());
  return flow;
}
function validateRemoteBrowserInput(value: unknown): XingchiManualBrowserInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConsoleDomainError("invalid_request", 400, "Invalid browser input");
  const input = value as Record<string, unknown>;
  if (input.type === "click" && typeof input.x === "number" && typeof input.y === "number"
    && Number.isInteger(input.x) && Number.isInteger(input.y) && input.x >= 0 && input.y >= 0 && input.x <= 1920 && input.y <= 1080) {
    return { type: "click", x: input.x, y: input.y };
  }
  if (input.type === "text" && typeof input.text === "string" && input.text.length > 0 && input.text.length <= 1024) return { type: "text", text: input.text };
  const keys = ["Tab", "Enter", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space"];
  if (input.type === "key" && typeof input.key === "string" && keys.includes(input.key)) return { type: "key", key: input.key as Extract<XingchiManualBrowserInput, { type: "key" }>["key"] };
  throw new ConsoleDomainError("invalid_request", 400, "Unsupported browser input");
}
function clearFlow(flow: Flow, status: "cancelled" | "expired" | "failed"): void {
  flow.status = status;
  flow.session = undefined;
  retainTerminal(flow);
}
function retainTerminal(flow: Flow): void {
  clearTimeout(flow.timer);
  flow.timer = setTimeout(() => { flow.session = undefined; flows.delete(flow.id); }, FLOW_TTL_MS);
  flow.timer.unref?.();
}
function expireFlow(flow: Flow, now: number): void {
  if (flow.expiresAt > now || ["complete", "cancelled", "expired"].includes(flow.status)) return;
  flow.cancelRequested = true;
  if (flow.createPromise === undefined) {
    clearFlow(flow, "expired");
    void flow.browser?.cancel();
  }
}
function toDto(flow: Flow): XingchiKeyCreationFlow {
  return {
    flowId: flow.id, status: flow.status, expiresAt: new Date(flow.expiresAt).toISOString(),
    ...(flow.accountEmail === undefined ? {} : { accountEmail: flow.accountEmail }),
    ...(flow.vendorSession === undefined ? {} : { vendorSession: flow.vendorSession }),
    ...(flow.errorCode === undefined ? {} : { errorCode: flow.errorCode }),
    ...(flow.errorMessage === undefined ? {} : { errorMessage: flow.errorMessage }),
    ...(flow.status === "complete" && flow.account ? { account: flow.account } : {}),
  };
}
function fail(flow: Flow, code: string, message: string): void {
  flow.status = "failed"; flow.errorCode = code; flow.errorMessage = message;
  flow.session = undefined; retainTerminal(flow);
}
function jsonError(error: unknown, set: { status?: string | number }): Response {
  const e = error instanceof ConsoleDomainError ? error : new ConsoleDomainError("xingchi_key_creation_failed", 500, "Xingchi key creation failed");
  set.status = e.status;
  return Response.json({ error: { code: e.code, message: e.message } }, { status: e.status });
}
function authHeaders(token: string): HeadersInit {
  return { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" };
}
function unwrap(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const envelope = value as Record<string, unknown>;
  if (envelope.code !== undefined && envelope.code !== 0) throw new Error("Vendor rejected request");
  return envelope.data ?? value;
}
async function vendorJson(fetcher: typeof fetch, path: string, token: string): Promise<unknown> {
  const response = await fetcher(`${API}${path}`, { headers: authHeaders(token), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error("Vendor request failed");
  return unwrap(await response.json());
}
function categoryFor(platform: string): XingchiKeyCreationCategoryId {
  const p = platform.toLowerCase();
  if (/anthropic|claude/.test(p)) return "anthropic";
  if (/openai|gpt/.test(p)) return "openai";
  if (/chinese|domestic|deepseek|qwen|doubao|kimi|zhipu|baichuan|minimax/.test(p)) return "chinese_ai";
  return "other";
}
function parseGroups(value: unknown): XingchiKeyCreationGroup[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): XingchiKeyCreationGroup[] => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const id = normalizeXingchiVendorId(item.id);
    if (id === null || typeof item.name !== "string" || typeof item.platform !== "string") return [];
    const rate = item.rate_multiplier ?? item.rateMultiplier;
    return [{ id, name: sanitizeXingchiVendorGroupName(item.name) ?? "", platform: item.platform, rateMultiplier: typeof rate === "number" && Number.isFinite(rate) ? rate : 1 }];
  });
}
function optionsFor(groups: readonly XingchiKeyCreationGroup[]): XingchiKeyCreationOptions {
  return { categories: CATEGORIES.map((id) => ({ id, groups: groups.filter((group) => categoryFor(group.platform) === id) })) };
}
function validateRequest(value: unknown): XingchiKeyCreateRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConsoleDomainError("invalid_request", 400, "Invalid key request");
  const v = value as Record<string, unknown>;
  if (typeof v.name !== "string" || v.name.trim().length < 1 || v.name.trim().length > 100 || typeof v.groupId !== "string" || !/^\w[\w-]{0,127}$/.test(v.groupId) || typeof v.category !== "string" || !(CATEGORIES as readonly string[]).includes(v.category)) throw new ConsoleDomainError("invalid_request", 400, "Name, category, or group is invalid");
  if (v.customKey !== undefined && (typeof v.customKey !== "string" || v.customKey.length < 1 || v.customKey.length > 512)) throw new ConsoleDomainError("invalid_request", 400, "Custom key must be a non-empty string of at most 512 characters");
  for (const key of ["quotaUsd", "rateLimit5hUsd", "rateLimit1dUsd", "rateLimit7dUsd"] as const) {
    const n = v[key]; if (n !== undefined && (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1_000_000)) throw new ConsoleDomainError("invalid_request", 400, `${key} must be a finite USD amount from 0 to 1000000`);
  }
  if (v.expiresInDays !== undefined && (!Number.isInteger(v.expiresInDays) || Number(v.expiresInDays) < 1 || Number(v.expiresInDays) > 3650)) throw new ConsoleDomainError("invalid_request", 400, "expiresInDays must be an integer from 1 to 3650");
  if (v.ipWhitelist !== undefined && (!Array.isArray(v.ipWhitelist) || v.ipWhitelist.length > 100 || v.ipWhitelist.some((ip) => typeof ip !== "string" || ip.length > 64 || canonicalBlockTarget(ip) === undefined))) throw new ConsoleDomainError("invalid_request", 400, "ipWhitelist must contain valid IP addresses or CIDRs");
  return value as XingchiKeyCreateRequest;
}
type VendorKey = { readonly id: string; readonly name: string };
function vendorKeys(raw: unknown): VendorKey[] {
  const value = unwrap(raw);
  const rows = Array.isArray(value) ? value : value && typeof value === "object" ? ((value as Record<string, unknown>).keys ?? (value as Record<string, unknown>).items) : [];
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row): VendorKey[] => {
    if (!row || typeof row !== "object") return [];
    const item = row as Record<string, unknown>;
    if ((typeof item.id !== "string" && typeof item.id !== "number") || typeof item.name !== "string") return [];
    return [{ id: String(item.id), name: item.name }];
  });
}
async function listKeys(fetcher: typeof fetch, token: string): Promise<VendorKey[]> {
  const response = await fetcher(`${API}/keys?page=1&page_size=100`, { headers: authHeaders(token), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error("Vendor key listing failed");
  return vendorKeys(await response.json());
}
async function revokeKey(fetcher: typeof fetch, token: string, id: string): Promise<boolean> {
  try {
    const response = await fetcher(`${API}/keys/${encodeURIComponent(id)}`, { method: "DELETE", headers: authHeaders(token), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) return false;
    const payload = unwrap(await response.json());
    return !(payload && typeof payload === "object" && "code" in payload && (payload as {code: unknown}).code !== 0);
  }
  catch { return false; }
}
async function startFlow(deps: XingchiKeyCreationDependencies, flow: Flow, registration?: XingchiRegistrationRequest, reconnectTarget?: {id:string;email:string}): Promise<void> {
  const onSession = async (session: XingchiManualBrowserSession): Promise<void> => {
    if (flow.cancelRequested || flow.status === "cancelled" || flow.status === "expired") return;
    flow.status = "validating";
    try {
      const result = await validateAccessToken(session.accessToken, session.refreshToken, deps.fetcher ?? fetch);
      if (flow.cancelRequested) return;
      if (!result.ok) { fail(flow, result.code, "The Xingchi session could not be validated; sign in again."); return; }
      if (flow.mode === "reconnect") {
        if (reconnectTarget === undefined || result.session.email.toLowerCase() !== reconnectTarget.email.toLowerCase()) { fail(flow,"identity_mismatch","Signed-in vendor account does not match the selected saved account."); return; }
      }
      const saved = flow.mode === "reconnect"
        ? await deps.vendorSessions.reconnect(flow.owner.tenantId,reconnectTarget!.id,result.session)
        : await deps.vendorSessions.save(flow.owner.tenantId, result.session);
      if (flow.cancelRequested) return;
      if (saved === null) { fail(flow,"vendor_session_not_found","The selected saved account no longer exists."); return; }
      flow.session = { email: result.session.email, accessToken: result.session.accessToken, vendorSessionId: saved.id };
      flow.vendorSession = saved;
      flow.accountEmail = result.session.email;
      flow.status = flow.mode === "reconnect" ? "complete" : "ready";
      if(flow.mode === "reconnect"){
        flow.session=undefined;
        try {await deps.snapshotInvalidator?.invalidate();}catch{ /* The refreshed session remains durable. */ }
        retainTerminal(flow);
      }
    } catch (error) { fail(flow, error instanceof ConsoleDomainError ? error.code : "profile_rejected", error instanceof ConsoleDomainError ? error.message : "The Xingchi session could not be validated; sign in again."); }
  };
  const browser = deps.browser ?? {
    start: async ({ onSession: capture, onStatus }: { onSession: typeof onSession; onStatus: (status: string) => void }) => {
      const manual = startManualBrowserLogin({ onStatus: onStatus as (status: "starting" | "waiting_for_login" | "session_captured" | "failed" | "cancelled" | "verification_required") => void, ...(registration === undefined ? {} : { registration }), remoteInteractionAllowed: () => deps.allowRemoteBrowser === true && !flow.cancelRequested && ["awaiting_login", "verification_required"].includes(flow.status) });
      void manual.result.then((result) => result.ok ? capture(result.session) : result.code !== "cancelled" && fail(flow, result.code, result.error));
      return { cancel: () => manual.cancel(), frame: () => manual.frame(), input: (action: XingchiManualBrowserInput) => manual.input(action) };
    },
  };
  try {
    flow.browser = await browser.start({ ...(registration === undefined ? {} : { registration }), onSession, onStatus: (status) => {
      if (flow.cancelRequested) return;
      if (status === "waiting_for_login") flow.status = "awaiting_login";
      if (status === "session_captured") flow.status = "validating";
      if (status === "verification_required") flow.status = "verification_required";
    } });
    registration = undefined;
    if (flow.cancelRequested) await flow.browser.cancel();
  } catch { fail(flow, "browser_error", "The local login browser could not be started"); }
}
function newFlow(deps: XingchiKeyCreationDependencies, owner: Owner, mode: XingchiKeyCreationMode, vendorSessionId?: string, remoteBrowserFlow = false): Flow {
  for (const existing of flows.values()) {
    if (existing.owner.tenantId === owner.tenantId && existing.owner.principal === owner.principal && !["complete", "failed", "cancelled", "expired"].includes(existing.status)) throw new ConsoleDomainError("flow_active", 409, "Finish or cancel the existing browser flow first");
  }
  if (flows.size >= MAX_FLOWS) {
    for (const [id, existing] of flows) {
      if (["complete", "failed", "cancelled", "expired"].includes(existing.status)) { clearTimeout(existing.timer); flows.delete(id); break; }
    }
  }
  if (flows.size >= MAX_FLOWS) throw new ConsoleDomainError("flow_limit", 429, "Too many active browser login flows");
  if ((mode === "saved_session" || mode === "reconnect") && (typeof vendorSessionId !== "string" || vendorSessionId.length === 0)) throw new ConsoleDomainError("invalid_request", 400, "A connected vendor session is required");
  const now = deps.now?.() ?? Date.now();
  const flow: Flow = { id: randomBytes(32).toString("base64url"), owner, expiresAt: now + FLOW_TTL_MS, mode, status: mode === "saved_session" ? "validating" : "starting", cancelRequested: false, remoteBrowserFlow, browserOperation: null, timer: setTimeout(() => undefined, 1) };
  clearTimeout(flow.timer);
  flow.timer = setTimeout(() => { expireFlow(flow, deps.now?.() ?? Date.now()); }, FLOW_TTL_MS);
  flow.timer.unref?.();
  if(mode==="reconnect")flow.reconnectSessionId=vendorSessionId!;
  flows.set(flow.id, flow);
  if (mode === "reconnect") {
    void (async () => {
      if(isXingchiKeyImportBusy(owner.tenantId,vendorSessionId!)){fail(flow,"session_busy","Finish the current session operation first.");return;}
      const target=(await deps.vendorSessions.list(owner.tenantId)).find(session=>session.id===vendorSessionId);
      if(flow.cancelRequested)return;
      if(!target){fail(flow,"vendor_session_not_found","The selected saved account no longer exists.");return;}
      if (!deps.browserAvailable && deps.allowRemoteBrowser !== true) { fail(flow,"browser_unavailable","No local browser is available");return; }
      await startFlow(deps,flow,undefined,{id:target.id,email:target.email});
    })();
  } else if (mode === "saved_session") {
    void (async () => {
      try {
        const row = (await deps.vendorSessions.tokens(owner.tenantId)).find((session) => session.id === vendorSessionId);
        if (row === undefined) throw new ConsoleDomainError("vendor_session_not_found",404,"Connected account not found");
        const checked = await validateAccessToken(row.access, row.refresh || null, deps.fetcher ?? fetch);
        if (!checked.ok) throw new ConsoleDomainError("vendor_session_invalid",409,"Connected account needs sign-in again");
        if (flow.cancelRequested) return;
        flow.session = { email: checked.session.email, accessToken: checked.session.accessToken, vendorSessionId: row.id };
        flow.vendorSession = { id: row.id, email: checked.session.email, status: "connected", connectedAt: new Date().toISOString() };
        flow.accountEmail = checked.session.email;
        flow.status = "ready";
      } catch (error) { fail(flow, error instanceof ConsoleDomainError ? error.code : "vendor_session_invalid", "Connected account needs sign-in again"); }
    })();
  }
  return flow;
}
async function cancelFlow(flow: Flow): Promise<void> {
  if (["complete", "cancelled", "expired"].includes(flow.status)) return;
  flow.cancelRequested = true;
  if (flow.createPromise) { await flow.createPromise.catch(() => undefined); return; }
  clearFlow(flow, "cancelled");
  await flow.browser?.cancel();
}
function vendorBody(request: XingchiKeyCreateRequest, groupId: string): Record<string, unknown> {
  return {
    name: request.name.trim(), group_id: /^\d+$/.test(groupId) ? Number(groupId) : groupId,
    ...(request.customKey === undefined ? {} : { custom_key: request.customKey }),
    ...(request.ipWhitelist === undefined ? {} : { ip_whitelist: request.ipWhitelist }),
    ...(request.quotaUsd === undefined ? {} : { quota: request.quotaUsd }),
    ...(request.expiresInDays === undefined ? {} : { expires_in_days: request.expiresInDays }),
    ...(request.rateLimit5hUsd === undefined ? {} : { rate_limit_5h: request.rateLimit5hUsd }),
    ...(request.rateLimit1dUsd === undefined ? {} : { rate_limit_1d: request.rateLimit1dUsd }),
    ...(request.rateLimit7dUsd === undefined ? {} : { rate_limit_7d: request.rateLimit7dUsd }),
  };
}
async function reconcileAndRevoke(fetcher: typeof fetch, token: string, name: string, baseline: ReadonlySet<string>): Promise<boolean> {
  try {
    const matches = (await listKeys(fetcher, token)).filter((key) => key.name === name && !baseline.has(key.id));
    if (matches.length !== 1) return false;
    return await revokeKey(fetcher, token, matches[0]!.id);
  } catch { return false; }
}
async function createKey(deps: XingchiKeyCreationDependencies, flow: Flow, request: XingchiKeyCreateRequest, group: XingchiKeyCreationGroup): Promise<Response> {
  const fetcher = deps.fetcher ?? fetch;
  const token = flow.session!.accessToken;
  const baseline = await listKeys(fetcher, token);
  if (baseline.length >= 100) throw new ConsoleDomainError("key_list_too_large", 409, "The vendor key list is too large to safely reconcile a new key");
  const baselineIds = new Set(baseline.map((key) => key.id));
  if (flow.cancelRequested || flow.expiresAt <= (deps.now?.() ?? Date.now())) {
    clearFlow(flow, flow.expiresAt <= (deps.now?.() ?? Date.now()) ? "expired" : "cancelled");
    throw new ConsoleDomainError("flow_cancelled", 409, "The flow ended before the vendor key was requested");
  }
  let response: Response | undefined;
  let result: unknown;
  try {
    response = await fetcher(`${API}/keys`, { method: "POST", headers: authHeaders(token), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), body: JSON.stringify(vendorBody(request, group.id)) });
    if (response.ok) result = unwrap(await response.json());
  } catch { result = undefined; }
  const key = result && typeof result === "object" ? result as Record<string, unknown> : undefined;
  const keyId = normalizeXingchiVendorId(key?.id);
  const rawKey = typeof key?.key === "string" ? key.key : typeof key?.api_key === "string" ? key.api_key : undefined;
  if (!response?.ok || !keyId || !rawKey) {
    const revoked = await reconcileAndRevoke(fetcher, token, request.name.trim(), baselineIds);
    fail(flow, "ambiguous_create", revoked ? "The vendor response was incomplete; any confirmed new key was revoked." : "The vendor result is ambiguous. Check the Xingchi key list before retrying.");
    throw new ConsoleDomainError("ambiguous_create", 502, flow.errorMessage!);
  }
  if (request.customKey !== undefined && rawKey !== request.customKey) {
    const revoked = await revokeKey(fetcher, token, keyId);
    fail(flow, "key_mismatch", revoked ? "Xingchi returned a key that did not match the supplied value." : "Xingchi returned a different key and it could not be revoked; contact support.");
    throw new ConsoleDomainError("key_mismatch", 502, flow.errorMessage!);
  }
  if (flow.cancelRequested || flow.expiresAt <= (deps.now?.() ?? Date.now())) {
    const revoked = await revokeKey(fetcher, token, keyId);
    clearFlow(flow, flow.expiresAt <= (deps.now?.() ?? Date.now()) ? "expired" : "cancelled");
    if (!revoked) throw new ConsoleDomainError("compensation_failed", 502, "The new Xingchi key could not be revoked after cancellation");
    throw new ConsoleDomainError("flow_cancelled", 409, "The flow was cancelled before the key could be saved");
  }
  let account: ProviderAccountResponse;
  try {
    const input: CreateProviderAccountRequest = { label: request.name.trim(), credentialKind: "api_key", secret: rawKey, vendorSessionId: flow.session!.vendorSessionId,
      vendorKeyId: keyId, vendorGroupId: group.id, vendorGroupName: sanitizeXingchiVendorGroupName(group.name, rawKey) };
    account = deps.providerAccounts.createXingchiKeyAccount
      ? await deps.providerAccounts.createXingchiKeyAccount(flow.owner.tenantId, input)
      : await deps.providerAccounts.createAccount(flow.owner.tenantId, "xingchi", input);
  } catch {
    const revoked = await revokeKey(fetcher, token, keyId);
    fail(flow, "account_save_failed", revoked ? "The key could not be saved locally; the vendor key was revoked." : "The key could not be saved and could not be revoked; contact support before retrying.");
    throw new ConsoleDomainError("account_save_failed", 500, flow.errorMessage!);
  }
  flow.account = account;
  flow.status = "complete";
  flow.session = undefined;
  retainTerminal(flow);
  try {
    await deps.auditRecorder?.record({ access: flow.owner.access, action: "xingchi_key_created", target: account.id });
    // Same reason as the import path: without catalog rows the first request
    // answers `model_not_found`. Discovery is best-effort — the account is
    // already durable and a failed probe must not fail the creation.
    try { await deps.syncProviderModels?.(flow.owner.tenantId, "xingchi"); } catch { /* the Fetch models button still works */ }
    await deps.snapshotInvalidator?.invalidate();
  } catch {
    throw new ConsoleDomainError("account_saved_refresh_failed", 500, "The key was saved, but routing refresh could not be confirmed.");
  }
  return Response.json({ flowId: flow.id, status: "complete", account, createdKeyName: request.name.trim() });
}

function validateStartRequest(value: unknown): { mode: XingchiKeyCreationMode; registration?: XingchiRegistrationRequest; vendorSessionId?: string } {
  if (typeof value === "string") { try { value=JSON.parse(value); } catch { throw new ConsoleDomainError("invalid_request",400,"Invalid sign-in request"); } }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConsoleDomainError("invalid_request",400,"Invalid sign-in request");
  const input=value as Record<string,unknown>;
  if ("aff_code" in input || "invitation_code" in input || "referralCode" in input || "referral_code" in input) throw new ConsoleDomainError("invalid_request",400,"Referral fields are not accepted");
  const mode=input.mode === undefined ? "login" : input.mode;
  if (mode !== "login" && mode !== "register" && mode !== "saved_session" && mode !== "reconnect") throw new ConsoleDomainError("invalid_request",400,"Invalid sign-in mode");
  if (mode === "saved_session" || mode === "reconnect") {
    if (typeof input.vendorSessionId !== "string" || input.vendorSessionId.length < 1 || input.vendorSessionId.length > 64) throw new ConsoleDomainError("invalid_request",400,"A connected vendor session is required");
    return {mode,vendorSessionId:input.vendorSessionId};
  }
  if (mode === "login") {
    if (input.registration !== undefined || input.vendorSessionId !== undefined) throw new ConsoleDomainError("invalid_request",400,"Invalid sign-in request");
    return {mode};
  }
  if (input.vendorSessionId !== undefined || typeof input.registration !== "object" || input.registration === null || Array.isArray(input.registration)) throw new ConsoleDomainError("invalid_request",400,"Registration details are required");
  const registration=input.registration as Record<string,unknown>;
  if (Object.keys(registration).some((key)=>!["email","password","confirmPassword"].includes(key)) || typeof registration.email!=="string" || registration.email.length>254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(registration.email) || typeof registration.password!=="string" || registration.password.length<6 || registration.password.length>256 || typeof registration.confirmPassword!=="string" || registration.confirmPassword!==registration.password) throw new ConsoleDomainError("invalid_request",400,"Check the email and confirm the password");
  return {mode,registration:{email:registration.email.trim(),password:registration.password,confirmPassword:registration.confirmPassword}};
}

export function createXingchiKeyCreationRoutes(deps: XingchiKeyCreationDependencies): Elysia {
  const app = new Elysia();
  const base = "/quota/xingchi-key-creation-flows";
  app.get("/quota/xingchi-vendor-sessions", async ({ request, set }) => {
    try {
      const access = requireTenantScope(deps.accessResolver(request), "dashboard:read");
      return { sessions: await deps.vendorSessions.list(access.tenantId) };
    } catch (error) { return jsonError(error, set); }
  });
  app.delete("/quota/xingchi-vendor-sessions/:sessionId", async ({ request, params, set }) => {
    try {
      const owner = tenantOwnerFor(deps, request);
      if (isXingchiKeyImportBusy(owner.tenantId, params.sessionId) || [...flows.values()].some((flow) => flow.owner.tenantId === owner.tenantId && flow.reconnectSessionId === params.sessionId && !["complete", "failed", "cancelled", "expired"].includes(flow.status))) throw new ConsoleDomainError("session_busy", 409, "Finish or cancel the current session operation first.");
      if (!lockXingchiSession(owner.tenantId, params.sessionId)) throw new ConsoleDomainError("session_busy", 409, "Finish the current session operation first.");
      try {
        const deleted = await deps.vendorSessions.delete(owner.tenantId, params.sessionId);
        if (!deleted) throw new ConsoleDomainError("vendor_session_not_found", 404, "Vendor session not found");
        await deps.snapshotInvalidator?.invalidate();
        return { sessionId: params.sessionId, status: "deleted" };
      } finally { unlockXingchiSession(owner.tenantId, params.sessionId); }
    } catch (error) { return jsonError(error, set); }
  });
  app.get("/quota/xingchi-vendor-sessions/:sessionId/keys", async ({ request, params, set }) => {
    try {
      const owner = tenantOwnerFor(deps, request);
      return await listXingchiImportCandidates(deps, owner.tenantId, params.sessionId);
    } catch (error) { return jsonError(error, set); }
  });
  app.post("/quota/xingchi-vendor-sessions/:sessionId/import-keys", async ({ request, params, body, set }) => {
    try {
      const owner = tenantOwnerFor(deps, request);
      const selection = validateXingchiKeyImportRequest(body);
      if ([...flows.values()].some((flow) => flow.owner.tenantId === owner.tenantId && flow.reconnectSessionId === params.sessionId && !["complete", "failed", "cancelled", "expired"].includes(flow.status))) throw new ConsoleDomainError("session_busy", 409, "Finish or cancel the reconnect first.");
      return await importXingchiKeys(deps, owner.tenantId, params.sessionId, owner.access, selection);
    } catch (error) { return jsonError(error, set); }
  });
  app.get("/quota/xingchi-promo/telegram", ({ request, set }) => {
    try { ownerFor(deps, request); }
    catch (error) { return jsonError(error, set); }
    set.status = 302;
    return new Response(null, { status: 302, headers: { location: XINGCHI_TELEGRAM_REFERRAL_URL, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  });
  app.get(`${base}/capabilities`, ({ request, set }) => {
    try { requireTenantScope(deps.accessResolver(request), "dashboard:read"); }
    catch (error) { return jsonError(error, set); }
    const access = deps.accessResolver(request);
    const local = isLoopback(deps.resolvePeerAddress(request));
    const canWrite = access?.tenantId != null && !!access.admissionIdentity && access.scopes.includes("dashboard:write");
    const remoteBrowserEnabled = deps.allowRemoteBrowser === true && canWrite;
    const browserAvailable = canWrite && (remoteBrowserEnabled || (deps.browserAvailable && local));
    return Response.json({ browserAvailable, localOnly: !remoteBrowserEnabled, remoteBrowserEnabled });
  });
  app.post(base, async ({ request, body, set }) => {
    try {
      const start = validateStartRequest(body ?? await request.text());
      const remoteBrowserFlow = deps.allowRemoteBrowser === true;
      const owner = start.mode === "saved_session" ? tenantOwnerFor(deps, request) : ownerFor(deps, request, remoteBrowserFlow);
      if (start.mode !== "saved_session" && start.mode !== "reconnect" && !deps.browserAvailable && !remoteBrowserFlow) throw new ConsoleDomainError("browser_unavailable", 409, "No local browser is available");
      const flow = newFlow(deps, owner, start.mode, start.vendorSessionId, remoteBrowserFlow);
      if (start.mode === "register") void startFlow(deps, flow, start.registration);
      else if (start.mode === "login") void startFlow(deps, flow);
      set.status = 201;
      return { flowId: flow.id, status: "starting", expiresAt: new Date(flow.expiresAt).toISOString(), browserAvailable: deps.browserAvailable };
    } catch (error) { return jsonError(error, set); }
  });
  app.get(`${base}/:flowId/browser/frame`, async ({ request, params, set }) => {
    try {
      if (deps.allowRemoteBrowser !== true) throw new ConsoleDomainError("loopback_required", 403, "Remote browser interaction is disabled");
      const flow = flowFor(deps, request, params.flowId);
      if (!["awaiting_login", "verification_required"].includes(flow.status) || !flow.browser?.frame) throw new ConsoleDomainError("flow_not_ready", 409, "The manual login browser is not available");
      if (flow.browserOperation !== null) throw new ConsoleDomainError("flow_busy", 409, "A browser action is still running");
      const operation = flow.browser.frame().then((frame) => {
        if (deps.allowRemoteBrowser !== true || !["awaiting_login", "verification_required"].includes(flow.status) || frame.imageBase64.length > 700_000) throw new ConsoleDomainError("flow_not_ready", 409, "The manual login browser is not available");
        return frame;
      });
      flow.browserOperation = operation.then(() => undefined).finally(() => { flow.browserOperation = null; });
      const frame = await operation;
      set.headers["cache-control"] = "no-store, no-cache, must-revalidate";
      set.headers["referrer-policy"] = "no-referrer";
      return frame;
    } catch (error) { return jsonError(error, set); }
  });
  app.post(`${base}/:flowId/browser/input`, async ({ request, params, body, set }) => {
    try {
      if (deps.allowRemoteBrowser !== true) throw new ConsoleDomainError("loopback_required", 403, "Remote browser interaction is disabled");
      const flow = flowFor(deps, request, params.flowId);
      if (!["awaiting_login", "verification_required"].includes(flow.status) || !flow.browser?.input) throw new ConsoleDomainError("flow_not_ready", 409, "The manual login browser is not available");
      if (flow.browserOperation !== null) throw new ConsoleDomainError("flow_busy", 409, "A browser action is still running");
      const input = validateRemoteBrowserInput(body);
      const operation = flow.browser.input(input);
      flow.browserOperation = operation.finally(() => { flow.browserOperation = null; });
      await flow.browserOperation;
      set.headers["cache-control"] = "no-store";
      return { ok: true };
    } catch (error) { return jsonError(error, set); }
  });
  app.get(`${base}/:flowId`, ({ request, params, set }) => {
    try { return toDto(flowFor(deps, request, params.flowId)); } catch (error) { return jsonError(error, set); }
  });
  app.delete(`${base}/:flowId`, async ({ request, params, set }) => {
    try {
      const flow = flowFor(deps, request, params.flowId);
      await cancelFlow(flow);
      return { flowId: flow.id, status: flow.status };
    } catch (error) { return jsonError(error, set); }
  });
  app.get(`${base}/:flowId/options`, async ({ request, params, set }) => {
    try {
      const flow = flowFor(deps, request, params.flowId);
      if (flow.status !== "ready" || !flow.session) throw new ConsoleDomainError("flow_not_ready", 409, "Sign in before loading key groups");
      const [rawGroups, rawRates] = await Promise.all([vendorJson(deps.fetcher ?? fetch, "/groups/available", flow.session.accessToken), vendorJson(deps.fetcher ?? fetch, "/groups/rates", flow.session.accessToken).catch(() => ({}))]);
      const rates = rawRates && typeof rawRates === "object" ? rawRates as Record<string, unknown> : {};
      flow.groups = parseGroups(rawGroups).map((group) => ({ ...group, rateMultiplier: typeof rates[group.id] === "number" && Number.isFinite(rates[group.id]) ? rates[group.id] as number : group.rateMultiplier }));
      return optionsFor(flow.groups);
    } catch (error) { return jsonError(error, set); }
  });
  app.post(`${base}/:flowId/keys`, async ({ request, params, body, set }) => {
    try {
      const flow = flowFor(deps, request, params.flowId);
      if (flow.status === "complete" && flow.account) return Response.json({ flowId: flow.id, status: "complete", account: flow.account, createdKeyName: flow.account.label });
      if (flow.createPromise) return Response.json(await (await flow.createPromise).clone().json());
      if (flow.status !== "ready" || !flow.session) throw new ConsoleDomainError("flow_not_ready", 409, "Complete the browser sign-in before creating a key");
      const requestBody = validateRequest(body);
      const promise = Promise.resolve().then(async () => {
        const groups = flow.groups ?? parseGroups(await vendorJson(deps.fetcher ?? fetch, "/groups/available", flow.session!.accessToken));
        flow.groups = groups;
        const group = groups.find((candidate) => candidate.id === requestBody.groupId && categoryFor(candidate.platform) === requestBody.category);
        if (!group) throw new ConsoleDomainError("invalid_group", 400, "Choose a group available to the signed-in Xingchi account");
        const provider = await deps.providerCatalog?.get(flow.owner.tenantId, "xingchi");
        if (deps.providerCatalog && (!provider || !provider.enabled || (provider.baseUrl !== undefined && !["https://xingchiapi.com", "https://api.xingchiapi.com/v1"].includes(provider.baseUrl.replace(/\/$/, ""))))) throw new ConsoleDomainError("provider_unavailable", 409, "Xingchi must use its official inference endpoint");
        if (flow.cancelRequested) throw new ConsoleDomainError("flow_cancelled", 409, "The flow was cancelled");
        return await createKey(deps, flow, requestBody, group);
      });
      flow.createPromise = promise;
      flow.status = "creating";
      try { return (await promise).clone(); }
      catch (error) {
        if (flow.status === "creating") {
          if (flow.cancelRequested) clearFlow(flow, "cancelled");
          else flow.status = "ready";
        }
        throw error;
      }
      finally { flow.createPromise = undefined; }
    } catch (error) { return jsonError(error, set); }
  });
  return app;
}
export function resetXingchiKeyCreationFlowsForTests(): void {
  for (const flow of flows.values()) { clearTimeout(flow.timer); void flow.browser?.cancel(); }
  flows.clear();
}
