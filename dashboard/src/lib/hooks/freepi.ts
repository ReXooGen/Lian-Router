/**
 * Freepi dashboard hooks.
 *
 * Four reads and two mutations, all against the console's own `/quota/freepi-*`
 * routes. The allowance query is keyed by session id so two linked identities
 * never share a cache entry — the numbers are per-account, and a shared key
 * would render one account's remaining credits under another's label.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { consoleRequest } from "../api";
import { queryKeys } from "../query-keys";

/** One linked Freepi identity. */
export interface FreepiVendorSession {
  readonly id: string;
  readonly email: string;
  readonly status: "connected" | "needs_login";
  readonly referralCode: string | null;
  readonly lastReadAt: string | null;
  readonly connectedAt: string;
}

/** Registration links the card shows so the operator signs up under the code. */
export interface FreepiRegistrationLinks {
  readonly signUpUrl: string;
  readonly signInUrl: string;
  readonly dashboardUrl: string;
  readonly referralCode: string;
}

export interface FreepiSessionsResponse {
  readonly sessions: readonly FreepiVendorSession[];
  readonly registration: FreepiRegistrationLinks;
}

/** The daily allowance block from `/dashboard/usage`. */
export interface FreepiAllowance {
  readonly left: number | null;
  readonly cap: number | null;
  readonly used: number | null;
  readonly resetsIn: string | null;
}

export interface FreepiUsageCounters {
  readonly requestsToday: number | null;
  readonly tokensToday: number | null;
  readonly lifetimeRequests: number | null;
  readonly creditBalance: number | null;
}

export interface FreepiAllowanceResponse {
  readonly available: boolean;
  readonly needsLogin: boolean;
  readonly suspended: boolean;
  readonly allowance: FreepiAllowance | null;
  readonly usage: FreepiUsageCounters | null;
  readonly keys: readonly { readonly id: string; readonly prefix: string; readonly status: string; readonly createdAt: string | null }[];
}

/** One advertised model row, grouped the way the vendor page groups it. */
export interface FreepiCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly maker: string | null;
  readonly group: "unlimited" | "allowance" | "credits" | "defense";
  readonly contextLimit: number | null;
  readonly vision: boolean;
  readonly reasoning: boolean;
  readonly toolCall: boolean;
  readonly intelligence: number | null;
  readonly allowanceMultiplier: number | null;
  /** True only for the id the vendor actually answers for. */
  readonly served: boolean;
}

export interface FreepiCatalogResponse {
  readonly groups: readonly {
    readonly id: FreepiCatalogModel["group"];
    readonly title: string;
    readonly note: string;
    readonly models: readonly FreepiCatalogModel[];
  }[];
  readonly source: string;
}

export function useFreepiSessions() {
  return useQuery({
    queryKey: queryKeys.quota.freepiSessions(),
    queryFn: () => consoleRequest<FreepiSessionsResponse>("/quota/freepi-sessions"),
  });
}

export function useFreepiAllowance(sessionId: string | null) {
  return useQuery({
    queryKey: queryKeys.quota.freepiAllowance(sessionId ?? ""),
    queryFn: () =>
      consoleRequest<FreepiAllowanceResponse>(
        `/quota/freepi-allowance?sessionId=${encodeURIComponent(sessionId ?? "")}`,
      ),
    enabled: sessionId !== null && sessionId.length > 0,
  });
}

export function useFreepiCatalog() {
  return useQuery({
    queryKey: queryKeys.quota.freepiCatalog(),
    queryFn: () => consoleRequest<FreepiCatalogResponse>("/quota/freepi-catalog"),
  });
}

export function useLinkFreepiSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { readonly email: string; readonly cookies: Record<string, string> }) =>
      consoleRequest<{ session: FreepiVendorSession }>("/quota/freepi-sessions", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.quota.freepiSessions() });
    },
  });
}

export function useUnlinkFreepiSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string) =>
      consoleRequest<{ deleted: boolean }>(`/quota/freepi-sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.quota.freepiSessions() });
    },
  });
}
