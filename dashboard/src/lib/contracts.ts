import type { healthStatus } from "../../../src/persistence/schema";
import type { SessionStatusResponse } from "../../../src/console/auth/session";
import type {
  AppealAccountRow as BackendAppealAccountRow,
  AppealCounts as BackendAppealCounts,
} from "../../../src/console/automation/appeal/contracts";
/**
 * Type-only projections of the console API contracts.
 *
 * These exports deliberately point at the existing backend contract modules; the
 * dashboard does not define a second set of endpoint request or response types.
 */
// `USAGE_DIMENSIONS` is re-exported as a value because the Usage page validates
// `?dim=` against it at runtime. The source is `usage-periods.ts`, not
// `stats/contracts.ts`: that module imports Elysia and pulls `node:crypto` into
// the browser bundle.
export { USAGE_DIMENSIONS, type UsageDimension } from "../../../src/console/domains/stats/usage-periods";
// `TENANT_KEY_SCOPES` is re-exported as a value so the API-key editor renders
// the backend's own assignable-scope list instead of a hand-kept copy. The
// module is pure (no imports), so it is safe in the browser bundle.
export { TENANT_KEY_SCOPES } from "../../../src/security/access-control";
export type { TenantScope } from "../../../src/security/access-control";

export type {
  SystemHealthResponse,
  UsageByResponse,
  UsageByRow,
  UsageChartResponse,
  UsageRequestDetail,
  UsageRequestItem,
  UsageRequestsResponse,
  UsageResponse,
  UsageSummaryResponse,
  UsageSummaryTotals,
} from "../../../src/console/domains/stats/contracts";

export type {
  ProviderResponse,
  CreateProviderRequest,
  UpdateProviderRequest,
  ModelCatalogResponse,
  ModelCatalogEntry,
  FlatModelCatalogEntry,
  OAuthDevicePollResponse,
  ProviderRoutingResponse,
  UpdateProviderRoutingRequest,
  CreateProviderAccountRequest,
  UpdateProviderAccountRequest,
  ProviderAccountResponse,
  ProviderAccountExport,
  ProviderAccountsExportResponse,
  ModelGroup,
  ModelGroupAccount,
  ModelGroupName,
  ModelGroupsResponse,
  ProbeAllAccountsResult,
  ProbeModelRequest,
  ProbeModelResult,
  ByokConnectionTestRequest,
  ByokConnectionTestResult,
  SetModelEnabledRequest,
} from "../../../src/console/providers/catalog/contracts";

export type { AccountHealthEventRecord } from "../../../src/providers/operations/account-health-service";
export type { ProviderPromotion } from "../../../src/providers/provider-metadata";

export type {
  ComboStrategy,
  ModelAliasRow,
  ModelAliasCreateInput,
  ModelAliasPatchInput,
  ModelComboRow,
  ModelComboCreateInput,
  ModelComboPatchInput,
} from "../../../src/console/routing/model/contracts";

export type {
  CreateApiKeyRequest,
  ApiKeyResponse,
  CreateApiKeyResponse,
  UpdateApiKeyResponse,
  RevealApiKeyResponse,
  ShareKeyResponse,
} from "../../../src/console/domains/api-keys/contracts";
export type { ApiKeyAccountOption, ApiKeyVendorAccountOption, ApiKeyAccountOptionsResponse, AccountMetadataRefreshResult } from "../../../src/console/domains/api-keys/account-policy";
export type {
  SharedKeySummary,
  SharedKeyActivityDetail,
  OwnerSharedKeyRequestEvent,
  OwnerSharedKeyActivityDetail,
  SharedKeyModelUsage,
  SharedKeyRequestEvent,
} from "../../../src/console/share/share-usage";

// Backup export returns the payload itself (it is the file the operator
// downloads); import returns the per-table counts plus the router-import
// report, so the page can show what was skipped and why.
export type { BackupPayload as BackupExportResponse } from "../../../src/console/backup/contracts";
export type { ImportResult as BackupImportResponse } from "../../../src/console/backup/service";
export type { ImportReport as BackupImportReport } from "../../../src/console/backup/nine-router";

export type { AuditEntry, AuditListPage } from "../../../src/console/domains/audit/contracts";

export type {
  StudioMessage,
  StudioAttachment,
  StudioMediaResult,
  StudioSessionView,
  StudioSessionSummary,
} from "../../../src/console/domains/studio/contracts";

export type {
  RuntimeSettingsResponse,
  UpdateRuntimeSettingsRequest,
} from "../../../src/console/settings/contracts";

// The update domain proxies the launcher's control socket; the wire shape is
// the backend DTO, so the modal renders exactly what the gateway validated.
export type {
  UpdateCheckResponse as UpdateCheck,
  UpdateProgressResponse as UpdateProgress,
  UpdateStatusResponse as UpdateStatus,
} from "../../../src/console/update/contracts";

export type { RedisMode } from "../../../src/persistence/readiness";

export type HealthStatus = (typeof healthStatus.enumValues)[number];

/**
 * The dashboard's session view: the wire `SessionStatusResponse`, narrowed to
 * its authenticated arm and renamed to the dashboard's camelCase convention.
 * Derived from the backend type rather than hand-written — the previous mirror
 * dropped `username` and made `display_name`/`is_first_boot`/
 * `session_expires_at` required, and nothing compared the two.
 */
export type SessionResponse = SessionStatusResponse;

export interface SessionUser {
  readonly id: string;
  readonly username: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly isFirstBoot: boolean;
  readonly sessionExpiresAt: string;
  readonly isPlatformAdmin: boolean;
}

export type {
  CreateNetworkPoolRequest,
  NetworkPoolResponse,
  HealthCheckResult,
  PoolStrategySetting,

} from "../../../src/console/routing/pools/contracts";
export type { PoolHealthEvent } from "../../../src/network/pool-health-machine";


export type {
  ToolDef,
  ToolRegistryEntry,
  ToolStatus,
  ApplyInput,
  ApplyConfigResult,
  DownloadResult,
  CliMappingInput,
  CliMappingSettings,
} from "../../../src/console/cli-tools/contracts";

// ── Prompt Injection ─────────────────────────────────────────────────────────
// Mirrors `src/console/prompt-injection/contracts.ts`; the backend DTO is the
// authority and `prompt-injection` parity stays structural because the page
// only reads and writes these shapes.
export type PromptInjectionMode = "prompt" | "script";
export type PromptInjectionPreset = "custom" | "assistant" | "uncensored" | "lian";
export type PromptInjectionPosition = "prepend" | "append";

export interface PromptInjectionTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface PromptInjectionEntry {
  readonly name: string;
  readonly active: boolean;
  readonly mode: PromptInjectionMode;
  readonly preset: PromptInjectionPreset;
  readonly content: string;
  readonly turns: readonly PromptInjectionTurn[];
  readonly position: PromptInjectionPosition;
  readonly enabled: boolean;
  /** Client IPs this injection never applies to; absent in older fixtures means an empty list. */
  readonly excludedClientIps?: readonly string[];
  /** API key ids this injection never applies to; a template id skips its children. */
  readonly excludedApiKeyIds?: readonly string[];
  /** Provider ids this injection never applies to. */
  readonly excludedProviders?: readonly string[];
  /** Model names this injection never applies to, in any spelling the request may carry. */
  readonly excludedModels?: readonly string[];
  readonly updatedAt: string;
}

export interface PromptInjectionCatalogEntry extends PromptInjectionEntry {
  readonly scope: "global" | "key" | "model";
  readonly target: string;
}

export interface PromptInjectionCatalog {
  readonly entries: readonly PromptInjectionCatalogEntry[];
  readonly global: PromptInjectionEntry | null;
  readonly userPrompts: Readonly<Record<string, PromptInjectionEntry>>;
  readonly prompts: Readonly<Record<string, PromptInjectionEntry>>;
}

export interface PromptInjectionInput {
  readonly name: string;
  readonly active: boolean;
  readonly mode: PromptInjectionMode;
  readonly preset: PromptInjectionPreset;
  readonly content: string;
  readonly turns: readonly PromptInjectionTurn[];
  readonly position: PromptInjectionPosition;
  readonly enabled: boolean;
  /** Client IPs this injection never applies to (normalized, compared as sets). */
  readonly excludedClientIps?: readonly string[];
  /** API key ids this injection never applies to; a template id skips its children. */
  readonly excludedApiKeyIds: readonly string[];
  /** Provider ids this injection never applies to. */
  readonly excludedProviders: readonly string[];
  /** Model names this injection never applies to, in any spelling the request may carry. */
  readonly excludedModels: readonly string[];
}

// ── Automation: CodeBuddy growth-activity report ─────────────────────────────
// Type-only re-exports from `src/console/automation/report/contracts.ts`. That
// module is safe to reference this way: `export type` is erased under
// `verbatimModuleSyntax`, so its Elysia-adjacent value graph never reaches the
// browser bundle. The request bodies are dashboard-local (the backend validates
// `unknown`), so they are declared here and pinned by
// `dashboard/src/automation-report-parity.test.ts`.
export type {
  ReportAccountRow,
  ReportAccountsResponse,
  ReportCounts,
  ReportHitResponse,
  ReportHitResult,
  ReportLastState,
  ReportSchedule,
  ReportScheduleResponse,
} from "../../../src/console/automation/report/contracts";

/**
 * `status` query parameter on `GET /automation/report/accounts`. The filter is
 * applied server-side; `counts` in the response stays global either way.
 */
export type ReportStatusFilter = "all" | "pending" | "hit" | "failed";

/** Wire body for `POST /automation/report/hit`. */
export interface ReportHitRequest {
  readonly providerId: "cb";
  readonly limit: number;
}

/** Wire body for `PUT /automation/report/schedule` (a full replace). */
export interface ReportScheduleRequest {
  readonly providerId: "cb";
  readonly enabled: boolean;
  readonly accountsPerRun: number;
  readonly intervalMinutes: number;
}

// Type-only re-exports from the appeal domain, mirrored from the report block
// above: the backend module is browser-safe under `export type` erasure.
export type {
  AppealSendResponse,
  AppealSendResult,
} from "../../../src/console/automation/appeal/contracts";

/** Latest upstream re-check outcome for an appealed account. */
export type AppealVerdict = "accepted" | "declined";

/** A re-check result also carries the arm that is not decided yet. */
export type AppealRecheckVerdict = AppealVerdict | "pending";

/** Global counts keep the backend totals and add the verdict split. */
export interface AppealCounts extends BackendAppealCounts {
  readonly accepted: number;
  readonly declined: number;
}

/**
 * One banned account. The verdict is layered over the appeal bookkeeping: an
 * acknowledgment can be accepted or declined, and `null` means not re-checked.
 */
export interface AppealAccountRow extends BackendAppealAccountRow {
  readonly verdict: AppealVerdict | null;
  readonly verdictCheckedAt: string | null;
  /** ZCode's `ZCT-…` acknowledgement; `null` for the buddy family. */
  readonly ticketId: string | null;
}

export interface AppealAccountsResponse {
  readonly providerId: string;
  readonly counts: AppealCounts;
  readonly accounts: readonly AppealAccountRow[];
}

/**
 * `status` query parameter on `GET /automation/appeal/accounts`. Server-side
 * filter like the report surface's; `counts` stays global either way.
 */
export type AppealStatusFilter =
  | "all"
  | "pending"
  | "appealed"
  | "failed"
  | "accepted"
  | "declined";

/** Provider ids the appeal surface files against. */
export type AppealProviderId = "cb" | "cbcn" | "workbuddy" | "zcode";

/** Wire body for `POST /automation/appeal/send`. */
export interface AppealSendRequest {
  readonly providerId: AppealProviderId;
  readonly limit: number;
  /** Empty string ⇒ the backend's default per-account message. */
  readonly message: string;
  /** Re-send to accounts that already have an acknowledged appeal. */
  readonly resend: boolean;
}

/** Wire body for `POST /automation/appeal/recheck`. */
export interface AppealRecheckRequest {
  readonly providerId: AppealProviderId;
  readonly limit: number;
  /** Omitted by this page: the backend picks its default model. */
  readonly modelId?: string;
}

export interface AppealRecheckResult {
  readonly accountId: string;
  readonly label: string;
  readonly verdict: AppealRecheckVerdict;
  readonly error: string | null;
}

export interface AppealRecheckResponse {
  readonly providerId: string;
  readonly attempted: number;
  readonly accepted: number;
  readonly declined: number;
  readonly pending: number;
  readonly results: readonly AppealRecheckResult[];
}

export interface PromptInjectionPreviewEntry {
  readonly scope: "global" | "key" | "model";
  readonly target: string;
  readonly mode: PromptInjectionMode;
  readonly preset: PromptInjectionPreset;
  readonly position: PromptInjectionPosition;
  readonly text?: string;
  readonly turns?: readonly PromptInjectionTurn[];
}

/**
 * One model-abuse ban, as the console reads it.
 *
 * A ban is keyed on the client address, not the API key: one key can be shared
 * by every recipient of a share link, so refusing the key would punish callers
 * that did nothing. `expiresAt` is epoch ms; the ban lapses on its own.
 */
export interface ModelAbuseBan {
  readonly ip: string;
  readonly reason: "repeated_invalid_model_requests";
  readonly expiresAt: number;
}

/** Generation surface: image/video output over an OpenAI-style provider. */
export type GenerationKind = "image" | "video";

export type GenerationTaskStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unknown";

export interface GenerationModel {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly modelId: string;
  readonly kind: GenerationKind;
}

export interface GenerationCatalog {
  readonly models: readonly GenerationModel[];
}

export interface GenerationImageItem {
  readonly url?: string;
  readonly b64Json?: string;
  readonly revisedPrompt?: string;
}

export interface GenerationImageTask {
  readonly id: string;
  readonly status: GenerationTaskStatus;
  readonly progress: number;
  readonly createdAt: number;
  readonly model?: string;
  readonly images: readonly GenerationImageItem[];
  readonly error?: string;
}

export interface GenerationVideoAsset {
  readonly url: string;
  readonly mime?: string;
  readonly width?: number;
  readonly height?: number;
}

export interface GenerationVideoTask {
  readonly id: string;
  readonly status: GenerationTaskStatus;
  readonly progress: number;
  readonly createdAt: number;
  readonly model?: string;
  readonly video?: GenerationVideoAsset;
  readonly error?: string;
}

export interface GenerationImageRequest {
  readonly providerId: string;
  readonly model: string;
  readonly prompt: string;
  readonly n: number;
  readonly size?: string;
}

export interface GenerationVideoRequest {
  readonly providerId: string;
  readonly model: string;
  readonly prompt: string;
  readonly size?: string;
  readonly duration?: number;
}
