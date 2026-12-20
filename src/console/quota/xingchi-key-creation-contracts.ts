import type { ProviderAccountResponse } from "../providers/catalog/contracts";

export type XingchiKeyCreationCategoryId = "anthropic" | "openai" | "chinese_ai" | "other";
export type XingchiKeyCreationMode = "login" | "register" | "saved_session" | "reconnect";
export type XingchiKeyCreationStatus =
  | "starting" | "awaiting_login" | "validating" | "verification_required" | "ready" | "creating"
  | "complete" | "failed" | "cancelled" | "expired";

export interface XingchiKeyCreationGroup { readonly id: string; readonly name: string; readonly platform: string; readonly rateMultiplier: number; }
export interface XingchiKeyCreationCategory { readonly id: XingchiKeyCreationCategoryId; readonly groups: readonly XingchiKeyCreationGroup[]; }
export interface XingchiKeyCreationOptions { readonly categories: readonly XingchiKeyCreationCategory[]; }
export interface XingchiRegistrationRequest { readonly email: string; readonly password: string; readonly confirmPassword: string; }
export interface XingchiVendorSessionResponse { readonly id: string; readonly email: string; readonly status: "connected" | "needs_login"; readonly connectedAt: string; }
export interface XingchiVendorSessionListResponse { readonly sessions: readonly XingchiVendorSessionResponse[]; }
export interface XingchiKeyCreationStartRequest { readonly mode?: XingchiKeyCreationMode; readonly registration?: XingchiRegistrationRequest; readonly vendorSessionId?: string; }
export interface XingchiKeyCreationStart { readonly flowId: string; readonly status: "starting"; readonly expiresAt: string; readonly browserAvailable: boolean; }
export interface XingchiKeyCreationFlow { readonly flowId: string; readonly status: XingchiKeyCreationStatus; readonly expiresAt: string; readonly accountEmail?: string; readonly vendorSession?: XingchiVendorSessionResponse; readonly errorCode?: string; readonly errorMessage?: string; readonly account?: ProviderAccountResponse; }
export interface XingchiKeyCreateRequest { readonly name: string; readonly groupId: string; readonly category: XingchiKeyCreationCategoryId; readonly customKey?: string; readonly ipWhitelist?: readonly string[]; readonly quotaUsd?: number; readonly expiresInDays?: number; readonly rateLimit5hUsd?: number; readonly rateLimit1dUsd?: number; readonly rateLimit7dUsd?: number; }
export interface XingchiKeyCreateResponse { readonly flowId: string; readonly status: "complete"; readonly account: ProviderAccountResponse; readonly createdKeyName: string; }
export interface XingchiKeyCreationCapability { readonly browserAvailable: boolean; readonly localOnly: boolean; readonly remoteBrowserEnabled: boolean; }
export interface XingchiRemoteBrowserFrame { readonly imageBase64: string; readonly width: number; readonly height: number; }
export type XingchiRemoteBrowserInput =
  | { readonly type: "click"; readonly x: number; readonly y: number }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "key"; readonly key: string };

export interface XingchiVendorKeyCandidate {
  readonly id: string;
  readonly name: string;
  readonly importable: boolean;
  /** Canonical official vendor group ID; null when missing, malformed, or conflicting. */
  readonly groupId?: string | null;
  /** Display-only vendor group label (e.g. "openAI"); null when absent or unsafe. */
  readonly groupName?: string | null;
}
export interface XingchiVendorKeyListResponse {
  readonly keys: readonly XingchiVendorKeyCandidate[];
}
export interface XingchiKeyImportRequest {
  readonly keyIds: readonly string[];
}

export type XingchiKeyImportStatus = "imported" | "duplicate" | "unavailable" | "failed";
export interface XingchiKeyImportResult {
  readonly name: string;
  readonly status: XingchiKeyImportStatus;
}
export interface XingchiKeyImportResponse {
  readonly routingRefreshWarning?: boolean;
  readonly imported: number;
  readonly duplicates: number;
  readonly unavailable: number;
  readonly failed: number;
  readonly results: readonly XingchiKeyImportResult[];
}
