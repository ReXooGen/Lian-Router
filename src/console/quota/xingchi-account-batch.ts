/**
 * Batch import of Xingchi accounts as full triples.
 *
 * A single-key import is only half an account: the `sk-` key authenticates
 * inference, while every `/api/v1/user/*` read — quota, balance, the daily
 * check-in — answers 401 to it. The dashboard session JWT is what makes those
 * work, and the operator already has the pair in hand from the signup run.
 *
 * So one row here is key + access token + refresh token. The session is
 * validated against the vendor before it is stored (an unverified token is a
 * row that can only ever render "needs sign-in"), and the account is then
 * created already bound to that session, which is the same foreign-key link the
 * interactive "Link session" dialog produces.
 *
 * A rejected token does not lose the key: the account is created key-only and
 * the row reports `session_rejected`, because routing inference still works and
 * the session can be relinked later.
 */
import { ConsoleDomainError } from "../shared/errors";
import { validateAccessToken } from "../../providers/integrations/xingchi/xingchi-link";
import type { CreateProviderAccountRequest } from "../providers/catalog/contracts";
import type { XingchiVendorSessionStore } from "../../providers/integrations/xingchi/xingchi-vendor-session-store";
import type { ProviderCatalogStore } from "../providers/catalog/contracts";
import type { AuditRecorder } from "../auth/service";
import type { AccessDecision } from "../../security/access-control";

const API_KEY_PATTERN = /^sk-[A-Za-z0-9_-]{20,512}$/;
const MAX_BATCH = 100;
const MAX_TOKEN_LENGTH = 8_192;

export interface XingchiBatchEntry {
  readonly apiKey: string;
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly label?: string;
}

export type XingchiBatchRowStatus =
  | "imported"
  | "duplicate"
  | "session_rejected"
  | "failed";

export interface XingchiBatchRow {
  readonly label: string;
  readonly status: XingchiBatchRowStatus;
  readonly email?: string;
  /** Operator-facing reason for anything that did not import cleanly. */
  readonly reason?: string;
}

export interface XingchiBatchResponse {
  readonly imported: number;
  readonly duplicates: number;
  readonly sessionRejected: number;
  readonly failed: number;
  readonly rows: readonly XingchiBatchRow[];
  readonly routingRefreshWarning?: boolean;
}

export interface XingchiBatchDependencies {
  readonly tenantId: string;
  readonly access: AccessDecision;
  readonly providerAccounts: Pick<ProviderCatalogStore, "createAccount">;
  readonly vendorSessions: XingchiVendorSessionStore;
  readonly syncProviderModels?: (tenantId: string, providerId: string) => Promise<{ synced: number }>;
  readonly snapshotInvalidator?: { invalidate(): Promise<number> | number };
  readonly auditRecorder?: Pick<AuditRecorder, "record">;
  readonly fetcher?: typeof fetch;
}

/** Validates the request body; throws a typed 400 rather than half-importing. */
export function validateXingchiBatchRequest(value: unknown): XingchiBatchEntry[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ConsoleDomainError("invalid_request", 400, "Send an accounts array");
  }
  const accounts = (value as Record<string, unknown>)["accounts"];
  if (!Array.isArray(accounts) || accounts.length === 0 || accounts.length > MAX_BATCH) {
    throw new ConsoleDomainError("invalid_request", 400, `Send between 1 and ${MAX_BATCH} accounts`);
  }
  const entries: XingchiBatchEntry[] = [];
  for (const [index, raw] of accounts.entries()) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ConsoleDomainError("invalid_request", 400, `Account ${index + 1} is not an object`);
    }
    const row = raw as Record<string, unknown>;
    const unknown = Object.keys(row).filter(
      (key) => !["apiKey", "accessToken", "refreshToken", "label"].includes(key),
    );
    if (unknown.length > 0) {
      throw new ConsoleDomainError("invalid_request", 400, `Account ${index + 1} carries unknown fields: ${unknown.join(", ")}`);
    }
    const apiKey = typeof row["apiKey"] === "string" ? row["apiKey"].trim() : "";
    if (!API_KEY_PATTERN.test(apiKey) || /masked|redacted|hidden|truncated/i.test(apiKey) || /[*•…]/.test(apiKey)) {
      throw new ConsoleDomainError("invalid_request", 400, `Account ${index + 1} has no usable sk- API key`);
    }
    const token = (field: "accessToken" | "refreshToken"): string | undefined => {
      const value = row[field];
      if (value === undefined || value === null || value === "") return undefined;
      if (typeof value !== "string" || value.length > MAX_TOKEN_LENGTH) {
        throw new ConsoleDomainError("invalid_request", 400, `Account ${index + 1} has an invalid ${field}`);
      }
      return value.trim();
    };
    const accessToken = token("accessToken");
    const refreshToken = token("refreshToken");
    const label = typeof row["label"] === "string" && row["label"].trim().length > 0
      ? row["label"].trim().slice(0, 200)
      : undefined;
    entries.push({
      apiKey,
      ...(accessToken !== undefined ? { accessToken } : {}),
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      ...(label !== undefined ? { label } : {}),
    });
  }
  return entries;
}

/** Imports each triple; one bad row never aborts the batch. */
export async function importXingchiAccountBatch(
  deps: XingchiBatchDependencies,
  entries: readonly XingchiBatchEntry[],
): Promise<XingchiBatchResponse> {
  const rows: XingchiBatchRow[] = [];
  let imported = 0;
  let duplicates = 0;
  let sessionRejected = 0;
  let failed = 0;
  let changed = false;

  for (const [index, entry] of entries.entries()) {
    const label = entry.label ?? entry.apiKey.slice(-8);

    let sessionId: string | null = null;
    let email: string | undefined;
    let rejection: string | undefined;
    if (entry.accessToken !== undefined) {
      // Validation is an enhancement, not the import: the key itself already
      // routes inference. Anything the vendor side throws (timeout, refused
      // connection, a body that is not JSON) is reported as an unlinked session
      // for this row, so one unreachable moment cannot fail the other nine.
      let checked: Awaited<ReturnType<typeof validateAccessToken>>;
      try {
        checked = await validateAccessToken(entry.accessToken, entry.refreshToken ?? null, deps.fetcher ?? fetch);
      } catch {
        checked = {
          ok: false,
          code: "profile_rejected",
          error: "the vendor could not be reached; this key was stored without a session",
        };
      }
      if (checked.ok) {
        try {
          const saved = await deps.vendorSessions.save(deps.tenantId, checked.session);
          sessionId = saved.id;
          email = checked.session.email;
        } catch {
          rejection = "the dashboard session could not be stored";
        }
      } else {
        rejection = checked.error;
      }
      if (sessionId === null) sessionRejected += 1;
    }

    const request: CreateProviderAccountRequest = {
      label,
      credentialKind: "api_key",
      secret: entry.apiKey,
      ...(sessionId !== null ? { vendorSessionId: sessionId } : {}),
    };
    try {
      const account = await deps.providerAccounts.createAccount(deps.tenantId, "xingchi", request);
      imported += 1;
      changed = true;
      rows.push({
        label: account.label,
        status: "imported",
        ...(email !== undefined ? { email } : {}),
        // The key imported, but its session did not: say why instead of
        // reporting a clean import the operator will have to discover later.
        ...(rejection !== undefined ? { reason: rejection } : {}),
      });
      try {
        await deps.auditRecorder?.record({
          access: deps.access,
          action: "xingchi_account_batch_imported",
          target: account.id,
          detail: { index, sessionLinked: sessionId !== null },
        });
      } catch { /* A failed audit cannot undo a durable import. */ }
    } catch (error) {
      const code = error instanceof ConsoleDomainError ? error.code : "";
      if (code === "provider_account_duplicate") {
        duplicates += 1;
        rows.push({ label, status: "duplicate", ...(email !== undefined ? { email } : {}), reason: "this key is already stored" });
      } else if (code === "vendor_session_not_found") {
        // The session row vanished between the save and the insert; the key is
        // still worth keeping, so retry once without the binding.
        try {
          const account = await deps.providerAccounts.createAccount(deps.tenantId, "xingchi", {
            label, credentialKind: "api_key", secret: entry.apiKey,
          });
          imported += 1;
          changed = true;
          sessionRejected += 1;
          rows.push({ label: account.label, status: "session_rejected", reason: "the session was not stored; relink it later" });
        } catch {
          failed += 1;
          rows.push({ label, status: "failed", reason: "the account could not be created" });
        }
      } else {
        failed += 1;
        rows.push({ label, status: "failed", reason: code || "the account could not be created" });
      }
      if (sessionId !== null && code === "provider_account_duplicate") changed = true;
    }
  }

  let routingRefreshWarning = false;
  if (changed) {
    try { await deps.syncProviderModels?.(deps.tenantId, "xingchi"); }
    catch { routingRefreshWarning = true; }
    try { await deps.snapshotInvalidator?.invalidate(); }
    catch { routingRefreshWarning = true; }
  }
  return {
    imported, duplicates, sessionRejected, failed, rows,
    ...(routingRefreshWarning ? { routingRefreshWarning: true } : {}),
  };
}
