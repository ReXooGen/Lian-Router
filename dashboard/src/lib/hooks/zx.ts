import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { consoleRequest } from "../api";
import { queryKeys } from "../query-keys";

export interface ZxSession {
  readonly id: string; readonly username: string; readonly email: string | null;
  readonly hasWebCookie: boolean; readonly connectedAt: string;
  /** `expired` means the stored www.12zx.net cookie no longer authenticates. */
  readonly webCookieState?: "unknown" | "valid" | "expired";
  readonly webCookieCheckedAt?: string | null;
}
export interface ZxTokenRow {
  readonly id: string; readonly name: string; readonly status: number; readonly createdAt: number | null;
  readonly expiresAt: number | null; readonly remainingQuota: number; readonly unlimitedQuota: boolean;
  readonly boundPoolName: string | null;
}
export interface ZxSessionBalance {
  readonly session: ZxSession; readonly available: boolean; readonly error?: string;
  readonly checkin?: { enabled: boolean; claimedToday: boolean; rewardPoints: number; continuousDays: number; totalDays: number; date: string | null };
  readonly quota?: { balance: number; expiringQuota24h: number; nearestExpiryAt: number | null; expiresInSeconds: number | null; keyRenewLocked?: boolean; quotaRenewLocked?: boolean };
  readonly tokens?: readonly ZxTokenRow[];
  readonly exchange?: { available: number; level: number; offers: readonly { id: string; name: string; rate: number; enabled: boolean; minimumLevel: number }[] } | null;
}
export interface ZxBalanceResponse { readonly sessions: readonly ZxSessionBalance[]; readonly quotaPerUnit: number | null; }

export interface ZxLoginFlow {
  readonly flowId: string; readonly status: "starting" | "awaiting_login" | "captured" | "failed" | "cancelled";
  readonly entry?: ZxBrowserEntry; readonly expiresAt: string; readonly errorCode?: string; readonly session?: ZxSession;
}
export interface ZxRenewFlow {
  readonly flowId: string; readonly status: "starting" | "awaiting_renew" | "captured" | "failed" | "cancelled";
  readonly expiresAt: string; readonly sessionId: string; readonly target: "quota" | "token"; readonly errorCode?: string;
}
export interface ZxLoginCapability { readonly browserAvailable: boolean; readonly localOnly: boolean; readonly remoteBrowserEnabled: boolean; }
export interface ZxCookieImportResult { readonly index: number; readonly username: string | null; readonly linked: boolean; readonly code?: string; }

const loadBalance = (signal?: AbortSignal) => consoleRequest<ZxBalanceResponse>("/quota/zx-balance", signal ? { signal } : undefined);
const loadSessions = (signal?: AbortSignal) => consoleRequest<{ sessions: readonly ZxSession[] }>("/quota/zx-vendor-sessions", signal ? { signal } : undefined);

export function useZxBalance() {
  return useQuery({ queryKey: queryKeys.zx.balance, queryFn: ({ signal }) => loadBalance(signal), staleTime: 30_000, refetchInterval: 60_000 });
}
export function useZxSessions() {
  return useQuery({ queryKey: queryKeys.zx.sessions, queryFn: ({ signal }) => loadSessions(signal) });
}
export function useZxLoginCapability(enabled: boolean) {
  return useQuery({ queryKey: queryKeys.zx.loginCapabilities, queryFn: ({ signal }) => consoleRequest<ZxLoginCapability>("/quota/zx-login-flows/capabilities", signal ? { signal } : undefined), enabled, staleTime: 60_000, retry: false });
}
export type ZxBrowserEntry = "login" | "register";
export function useStartZxLogin() {
  return useMutation({ mutationFn: (entry: ZxBrowserEntry = "login") => consoleRequest<{ flowId: string; status: "starting"; entry: ZxBrowserEntry; expiresAt: string; browserAvailable: boolean }>("/quota/zx-login-flows", { method: "POST", body: JSON.stringify({ entry }) }) });
}
export function useZxLoginFlow(flowId: string | null) {
  return useQuery({ queryKey: queryKeys.zx.loginFlow(flowId ?? ""), queryFn: ({ signal }) => consoleRequest<ZxLoginFlow>(`/quota/zx-login-flows/${encodeURIComponent(flowId ?? "")}`, signal ? { signal } : undefined), enabled: flowId !== null, staleTime: 0, retry: false, refetchInterval: query => ["starting", "awaiting_login"].includes(query.state.data?.status ?? "") ? 1500 : false });
}
export async function cancelZxLogin(flowId: string): Promise<void> {
  await consoleRequest(`/quota/zx-login-flows/${encodeURIComponent(flowId)}`, { method: "DELETE" });
}
export function useStartZxRenew() {
  return useMutation({ mutationFn: (input: { sessionId: string; target: "quota" | "token" }) => consoleRequest<{ flowId: string; status: "starting"; expiresAt: string; browserAvailable: boolean }>("/quota/zx-renew-flows", { method: "POST", body: JSON.stringify(input) }) });
}
export function useZxRenewFlow(flowId: string | null) {
  return useQuery({ queryKey: queryKeys.zx.renewFlow(flowId ?? ""), queryFn: ({ signal }) => consoleRequest<ZxRenewFlow>(`/quota/zx-renew-flows/${encodeURIComponent(flowId ?? "")}`, signal ? { signal } : undefined), enabled: flowId !== null, staleTime: 0, retry: false, refetchInterval: query => ["starting", "awaiting_renew"].includes(query.state.data?.status ?? "") ? 1500 : false });
}
export async function cancelZxRenew(flowId: string): Promise<void> {
  await consoleRequest(`/quota/zx-renew-flows/${encodeURIComponent(flowId)}`, { method: "DELETE" });
}
export function useZxAutoClaim() {
  return useQuery({ queryKey: queryKeys.zx.autoClaim, queryFn: ({ signal }) => consoleRequest<{ enabled: boolean }>("/quota/zx-auto-claim", signal ? { signal } : undefined) });
}
export function useZxActions() {
  const client = useQueryClient();
  const refresh = async () => Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.zx.balance }),
    client.invalidateQueries({ queryKey: queryKeys.zx.sessions }),
    client.invalidateQueries({ queryKey: queryKeys.providers.accounts("zx") }),
    client.invalidateQueries({ queryKey: queryKeys.providers.all }),
  ]);
  return {
    link: useMutation({ gcTime: 0, retry: false, mutationFn: (input: { accessToken: string; webCookie?: string }) => consoleRequest<{ session: ZxSession }>("/quota/zx-vendor-sessions", { method: "POST", body: JSON.stringify(input) }), onSuccess: refresh }),
    addWebCookie: useMutation({ mutationFn: (input: { sessionId: string; webCookie: string }) => consoleRequest<{ linked: boolean }>(`/quota/zx-vendor-sessions/${encodeURIComponent(input.sessionId)}/web-cookie`, { method: "POST", body: JSON.stringify({ webCookie: input.webCookie }) }), onSuccess: refresh }),
    addWebCookies: useMutation({ mutationFn: (entries: readonly { webCookie: string }[]) => consoleRequest<{ results: readonly ZxCookieImportResult[] }>("/quota/zx-vendor-sessions/web-cookies", { method: "POST", body: JSON.stringify({ entries }) }), onSuccess: refresh }),
    removeSession: useMutation({ mutationFn: (sessionId: string) => consoleRequest<{ deleted: boolean }>(`/quota/zx-vendor-sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }), onSuccess: refresh }),
    checkin: useMutation({ mutationFn: (sessionId: string) => consoleRequest<{ claimed: boolean; alreadyClaimed?: boolean }>("/quota/zx-checkin", { method: "POST", body: JSON.stringify({ sessionId }) }), onSuccess: refresh }),
    setAutoClaim: useMutation({ mutationFn: (enabled: boolean) => consoleRequest<{ enabled: boolean }>("/quota/zx-auto-claim", { method: "POST", body: JSON.stringify({ enabled }) }), onSuccess: async () => { await refresh(); await client.invalidateQueries({ queryKey: queryKeys.zx.autoClaim }); } }),
    createKey: useMutation({ mutationFn: (input: { sessionId: string; name: string; expiresInHours: number }) => consoleRequest<{ account: unknown; token: { id: string; name: string; expiresAt: number; keyPreview: string } }>("/quota/zx-tokens", { method: "POST", body: JSON.stringify(input) }), onSuccess: refresh }),
    deleteKey: useMutation({ mutationFn: (input: { sessionId: string; tokenId: string }) => consoleRequest<{ deleted: boolean }>(`/quota/zx-tokens/${encodeURIComponent(input.sessionId)}/${encodeURIComponent(input.tokenId)}`, { method: "DELETE" }), onSuccess: refresh }),
    exchange: useMutation({ mutationFn: (input: { sessionId: string; points: number }) => consoleRequest<{ result: unknown }>("/quota/zx-exchange", { method: "POST", body: JSON.stringify(input) }), onSuccess: refresh }),
  };
}
