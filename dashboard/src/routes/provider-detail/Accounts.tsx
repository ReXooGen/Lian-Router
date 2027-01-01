import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Download,
  FlaskConical,
  Link2,
  Loader2,
  LockOpen,
  Pencil,
  PowerOff,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react";
import { FREEPI_API_URL } from "./freepi-links";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { consoleRequest } from "../../lib/api";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { HealthEventsModal } from "../../components/HealthEventsModal";
import { AccountProbeDialog, type AccountProbeModel } from "./AccountProbeDialog";
import { XingchiLinkSessionDialog } from "./XingchiLinkSessionDialog";
import { Dialog } from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Select } from "../../components/ui/select";
import { Inline } from "../../components/ui/inline";
import { Stack } from "../../components/ui/stack";
import {
  useCreateProviderAccount,
  useExportProviderAccounts,
  useProviderModels,
  useRecoverAccount,
  useUpdateProviderAccount,
} from "../../lib/hooks/providers";
import { useImportXingchiAccountsBatch, useRefreshAccountQuota } from "../../lib/hooks/quota";
import { useNetworkPools } from "../../lib/hooks/network";
import { getErrorMessage } from "../../lib/helpers";
import { queryKeys } from "../../lib/query-keys";
import {
  assignAccountNames,
  parseCredentialBatch,
  type ParsedCredentialEntry,
} from "../../lib/credential-extract";
import {
  isCompleteXingchiEntry,
  parseXingchiCredentialBatch,
} from "../../lib/xingchi-batch-credentials";
import { formatResetDistance } from "../../lib/quota-formatters";
import { downloadTextFile } from "../../lib/download";
import { networkPoolLabel } from "../../lib/network-pool-label";
import { toast } from "../../lib/toast";
import type { ProviderAccountResponse } from "../../lib/contracts";



const ACCOUNTS_SEARCH_THRESHOLD = 5;
const DEFAULT_ACCOUNTS_PAGE_SIZE = 25;
export function toggleExternalAccountSelection(
  accountIds: readonly string[],
  selected: ReadonlySet<string>,
): ReadonlySet<string> {
  const allSelected = accountIds.length > 0 && accountIds.every((id) => selected.has(id));
  const next = new Set(selected);
  for (const id of accountIds) {
    if (allSelected) next.delete(id);
    else next.add(id);
  }
  return next;
}
const ACCOUNTS_PAGE_SIZE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "25", label: "25 / page" },
  { value: "50", label: "50 / page" },
  { value: "100", label: "100 / page" },
];

/**
 * One entry in the account proxy-pool picker. The label is resolved here rather
 * than on the account: the API returns only the pool id, so a renamed pool
 * cannot leave a stale label on an account that binds it.
 */
interface NetworkPoolOption {
  readonly id: string;
  readonly label: string;
}

/**
 * Picker values for the two non-pool egress modes.
 *
 * Sentinels rather than the empty string: Radix's `Select.Value` treats `""` as
 * "nothing selected" and renders the trigger's placeholder, so an account on the
 * group mode displayed "Select…" instead of its actual choice. A distinct value
 * per mode is also what makes the three states readable at a glance — the
 * operator can see which egress is active without opening the list.
 *
 * Neither can collide with a pool id, because those are uuids.
 */
const GROUP_EGRESS = "group";
const DIRECT_EGRESS = "direct";

/** The picker value for one account's current egress mode. */
function accountEgressValue(account: ProviderAccountResponse): string {
  if (account.bypassProxy) return DIRECT_EGRESS;
  return account.networkPoolId ?? GROUP_EGRESS;
}

/** The account patch one picker value means. Both pooled modes leave the
 * account on a pooled egress, so they clear the direct flag; only the direct
 * sentinel sets it. */
function accountEgressPatch(
  value: string,
): { networkPoolId: string | null } | { bypassProxy: true } {
  if (value === DIRECT_EGRESS) return { bypassProxy: true };
  return { networkPoolId: value === GROUP_EGRESS ? null : value };
}

/** What one egress choice does, in the operator's terms. */
function egressHint(value: string): string {
  if (value === DIRECT_EGRESS) {
    return "Dials direct: this account never uses a proxy pool, even when the provider routes through one.";
  }
  if (value === GROUP_EGRESS) {
    return "Joins the tenant's pool group for this provider; direct only when the provider bypasses pools.";
  }
  return "Pins this account's egress to one pool. If that pool is unavailable the account is skipped rather than dialed direct.";
}


function accountStatusRank(status: string): number {
  if (status === "active") return 0;
  if (status === "degraded") return 1;
  if (status === "cooldown") return 2;
  return 3;
}

/** Count of per-model backoffs still in force, and the soonest deadline. */
function activeModelCooldowns(
  account: ProviderAccountResponse,
): { count: number; soonest: string } | undefined {
  const entries = Object.entries(account.modelCooldowns ?? {}).filter(
    ([, at]) => Number.isFinite(new Date(at).getTime()) && new Date(at).getTime() > Date.now(),
  );
  if (entries.length === 0) return undefined;
  const soonest = entries.map(([, at]) => at).sort()[0];
  return soonest === undefined ? undefined : { count: entries.length, soonest };
}

function AccountStatusBadge({
  account,
}: {
  readonly account: ProviderAccountResponse;
}): ReactNode {
  const cooldownUntilMs = account.cooldownUntil ? new Date(account.cooldownUntil).getTime() : NaN;
  const hasActiveCooldown = Number.isFinite(cooldownUntilMs) && cooldownUntilMs > Date.now();
  const modelCooldowns = activeModelCooldowns(account);
  // `disabled` is the terminal state, so it is checked first: a disabled row
  // can still carry a stale `cooldownUntil`, and showing "Cooldown" there hid
  // the fact that the account is actually parked. The category/reason are
  // surfaced too, so a disabled account is as diagnosable as a cooldown.
  if (account.status === "disabled") {
    // A rejected credential is not a cooldown: it cannot clear on its own, so
    // the row says what the operator must actually do. The raw category is kept
    // in the tooltip so the reason is still inspectable.
    const revoked = account.lastErrorCategory === "auth_invalidated";
    return (
      <Inline gap="4px">
        <Badge tone="disabled" dot title={account.lastError}>
          Disabled
        </Badge>
        {revoked ? (
          <Badge tone="warn" title={account.lastError}>
            Re-login required
          </Badge>
        ) : account.lastErrorCategory ? (
          <Badge tone="warn" title={account.lastError}>
            {account.lastErrorCategory}
          </Badge>
        ) : null}
      </Inline>
    );
  }
  if (account.status === "active") {
    // An account can be `active` and still have per-model backoffs: the router
    // skips those (account, model) pairs while the account stays usable for
    // every other model. Showing a bare "Active" hid that entirely.
    return (
      <Inline gap="4px">
        <Badge tone="ok" dot>
          Active
        </Badge>
        {modelCooldowns ? (
          <Badge tone="warn" dot>
            {modelCooldowns.count} model{modelCooldowns.count === 1 ? "" : "s"} cooling
          </Badge>
        ) : null}
      </Inline>
    );
  }
  if (account.status === "cooldown" || hasActiveCooldown)
    return (
      <Inline gap="4px">
        <Badge tone="warn" dot>
          Cooldown{" "}
          {account.cooldownUntil ? `(${formatResetDistance(account.cooldownUntil)})` : ""}
        </Badge>
        {account.lastErrorCategory ? (
          <Badge tone="warn" title={account.lastError}>
            {account.lastErrorCategory}
          </Badge>
        ) : null}
      </Inline>
    );
  if (account.status === "degraded")
    return (
      <Inline gap="4px">
        <Badge tone="warn" dot>
          Degraded ({account.consecutiveFailures ?? 0})
        </Badge>
        {account.lastErrorCategory ? (
          <Badge tone="warn" title={account.lastError}>
            {account.lastErrorCategory}
          </Badge>
        ) : null}
      </Inline>
    );
  return <Badge tone="disabled">Disabled</Badge>;
}

/** Compact account-card detail: status is shown in the badge, not raw errors. */
function accountDetail(account: ProviderAccountResponse): string {
  return account.credentialKind === "oauth"
    ? "OAuth"
    : account.credentialKind === "api_key"
      ? "API key"
      : "No credential";
}

function KeyControls({ compact, children }: { compact: boolean; children: ReactNode }): ReactNode {
  if (!compact) return children;
  return (
    <details className="fp-key-controls">
      <summary><ChevronRight size={12} aria-hidden="true" />Key controls</summary>
      {children}
    </details>
  );
}

function AccountRow({
  providerId,
  account,
  pools,
  selected,
  onToggleSelect,
  onDelete,
  onRelogin,
  onLink,
  models,
  modelsLoading,
}: {
  readonly providerId: string;
  readonly account: ProviderAccountResponse;
  /** The tenant's pools, for the binding picker. Loaded once by the list. */
  readonly pools: readonly NetworkPoolOption[];
  readonly selected: boolean;
  readonly onToggleSelect: (accountId: string, next: boolean) => void;
  readonly onDelete: (account: ProviderAccountResponse) => void;
  /** Starts the OAuth re-login flow for this account (AutoClaw only). */
  readonly onRelogin?: (account: ProviderAccountResponse) => void;
  /** Opens the vendor-session link dialog (xingchi only). */
  readonly onLink?: (account: ProviderAccountResponse) => void;
  /** The provider's catalog, loaded once by the list for every probe dialog. */
  readonly models: readonly AccountProbeModel[];
  readonly modelsLoading: boolean;
}): ReactNode {
  const update = useUpdateProviderAccount();
  const recover = useRecoverAccount();
  const testQuota = useRefreshAccountQuota(account.id);
  const disabled = account.status === "disabled";
  const cooldownUntilMs = account.cooldownUntil ? new Date(account.cooldownUntil).getTime() : NaN;
  const hasActiveCooldown = Number.isFinite(cooldownUntilMs) && cooldownUntilMs > Date.now();
  const isRecoverable =
    account.status === "cooldown" || hasActiveCooldown || account.status === "degraded";
  const [showHistory, setShowHistory] = useState(false);
  const [reloginPending, setReloginPending] = useState(false);
  const reloginTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (reloginTimer.current !== null) window.clearTimeout(reloginTimer.current);
  }, []);
  const handleRelogin = useCallback(() => {
    if (onRelogin === undefined || reloginPending) return;
    setReloginPending(true);
    try {
      onRelogin(account);
    } finally {
      // The authorize URL mint happens in the parent; keep the spinner visible
      // long enough to cover the popup hand-off without tracking its promise.
      reloginTimer.current = window.setTimeout(() => setReloginPending(false), 2500);
    }
  }, [onRelogin, reloginPending, account]);
  const [showProbe, setShowProbe] = useState(false);
  const [, setTick] = useState(0);
  const [renaming, setRenaming] = useState(false);
  const [draftLabel, setDraftLabel] = useState("");
  const [draftMaxInflight, setDraftMaxInflight] = useState(
    account.maxInflight === null ? "" : String(account.maxInflight),
  );
  const label = account.label || account.id.slice(0, 8);
  useEffect(() => {
    setDraftMaxInflight(account.maxInflight === null ? "" : String(account.maxInflight));
  }, [account.maxInflight]);
  useEffect(() => {
    if (!hasActiveCooldown || !account.cooldownUntil) return;
    if (new Date(account.cooldownUntil).getTime() - Date.now() <= 0) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => clearInterval(timer);
  }, [account.cooldownUntil, hasActiveCooldown]);

  const saveLabel = () => {
    const next = draftLabel.trim();
    setRenaming(false);
    if (!next || next === (account.label ?? "")) return;
    update.mutate(
      { providerId, accountId: account.id, request: { label: next } },
      {
        onSuccess: () => toast.success("Account renamed", next),
        onError: (err) =>
          toast.error(
            "Rename failed",
            (err as { message?: string }).message ?? "Unable to rename account",
          ),
      },
    );
  };
  const saveMaxInflight = () => {
    const value = draftMaxInflight.trim();
    const maxInflight = value === "" ? null : Number(value);
    if (maxInflight !== null && (!Number.isSafeInteger(maxInflight) || maxInflight < 1)) {
      toast.error("Invalid max inflight", "Enter a positive whole number or leave it empty to inherit.");
      return;
    }
    update.mutate(
      { providerId, accountId: account.id, request: { maxInflight } },
      {
        onSuccess: () => toast.success("Max inflight updated", label),
        onError: (err) =>
          toast.error(
            "Update failed",
            (err as { message?: string }).message ?? "Unable to update max inflight",
          ),
      },
    );
  };

  const toggleEnabled = () => {
    const nextActive = disabled;
    update.mutate(
      {
        providerId,
        accountId: account.id,
        request: { status: nextActive ? "active" : "disabled" },
      },
      {
        onSuccess: () =>
          toast.success(nextActive ? "Account enabled" : "Account disabled", label),
        onError: (err) =>
          toast.error(
            "Update failed",
            (err as { message?: string }).message ?? "Unable to update account",
          ),
      },
    );
  };

  const handleTest = () => {
    testQuota.mutate(undefined, {
      onSuccess: (result) => {
        if (result?.ok) toast.success("Account test passed", label);
        else toast.error("Account test failed", result?.message ?? "Provider reported an error");
      },
      onError: (err) =>
        toast.error(
          "Account test failed",
          (err as { message?: string }).message ?? "Unable to test account",
        ),
    });
  };

  const deleteButton = (
    <Button
      size="icon"
      variant="danger"
      icon={<Trash2 size={12} />}
      label="Delete"
      aria-label={`Delete ${label}`}
      onClick={() => onDelete(account)}
      title="Delete account"
    />
  );

  return (
    <>
      <div
        className="account-row"
        role="listitem"
        data-selected={selected ? "true" : undefined}
        style={{ opacity: disabled ? 0.62 : 1 }}
      >
        <div className="account-row-check">
          <input
            type="checkbox"
            checked={selected}
            onChange={(event) => onToggleSelect(account.id, event.target.checked)}
            aria-label={`Select ${label}`}
            style={{ cursor: "pointer" }}
          />
        </div>

        <div className="account-row-main">
          <div className="account-row-title">
            {renaming ? (
              <Input
                value={draftLabel}
                onChange={(event) => setDraftLabel(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") saveLabel();
                  if (event.key === "Escape") setRenaming(false);
                }}
                onBlur={saveLabel}
                autoFocus
                aria-label="Account label"
                style={{ fontSize: "12.5px", maxWidth: "240px" }}
              />
            ) : (
              <>
                <span className="account-row-name" title={account.label || account.id}>
                  {label}
                </span>
                <button
                  type="button"
                  className="account-row-rename"
                  title="Rename account"
                  aria-label={`Rename ${label}`}
                  onClick={() => {
                    setDraftLabel(account.label ?? "");
                    setRenaming(true);
                  }}
                >
                  <Pencil size={11} />
                </button>
                {account.accountEmail ? (
                  <span
                    style={{
                      fontSize: "11.5px",
                      color: "var(--text-secondary)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      marginLeft: "4px",
                    }}
                    title={account.accountEmail}
                  >
                    {account.accountEmail}
                  </span>
                ) : null}
              </>
            )}
          </div>
          <div className="account-row-meta" title={accountDetail(account)}>
            <AccountStatusBadge account={account} />
            <span className="account-row-detail">{accountDetail(account)}</span>
          </div>
          <KeyControls compact={providerId === "freepi" && account.credentialKind === "api_key"}>
            <div
              className="account-row-detail"
              aria-label={`Usage for ${label}`}
              style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px" }}
            >
              <span>
                Today: {account.usageToday.totalTokens.toLocaleString()} tokens ·{" "}
                {account.usageToday.requests.toLocaleString()} requests
              </span>
              <span title="Lifetime totals are backfilled from telemetry still retained when tracking starts; new totals survive telemetry cleanup.">
                All time: {account.usageAllTime.totalTokens.toLocaleString()} tokens ·{" "}
                {account.usageAllTime.requests.toLocaleString()} requests
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", marginTop: "6px" }}>
              <label
                htmlFor={`max-inflight-${account.id}`}
                style={{ fontSize: "11px", color: "var(--text-muted)", whiteSpace: "nowrap", flexShrink: 0 }}
              >
                Max inflight
              </label>
              <Input
                id={`max-inflight-${account.id}`}
                type="number"
                min="1"
                step="1"
                value={draftMaxInflight}
                placeholder="Inherit"
                onChange={(event) => setDraftMaxInflight(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") saveMaxInflight();
                }}
                aria-label={`Max inflight for ${label}`}
                style={{ width: "72px", padding: "4px 7px", minHeight: "28px" }}
              />
              <Button
                size="sm"
                variant="secondary"
                onClick={saveMaxInflight}
                disabled={update.isPending}
              >
                Save
              </Button>
            </div>
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", marginTop: "6px" }}>
              <label
                htmlFor={`proxy-pool-${account.id}`}
                style={{ fontSize: "11px", color: "var(--text-muted)", whiteSpace: "nowrap", flexShrink: 0 }}
              >
                Egress
              </label>
              <Select
                id={`proxy-pool-${account.id}`}
                size="sm"
                aria-label={`Egress for ${label}`}
                value={accountEgressValue(account)}
                disabled={update.isPending}
                onValueChange={(value) =>
                  update.mutate(
                    {
                      providerId,
                      accountId: account.id,
                      request: accountEgressPatch(value),
                    },
                    {
                      onSuccess: () =>
                        toast.success(
                          value === GROUP_EGRESS
                            ? "Using the provider pool group"
                            : value === DIRECT_EGRESS
                              ? "Egress set to direct"
                              : "Proxy pool updated",
                          label,
                        ),
                      onError: (err) =>
                        toast.error(
                          "Update failed",
                          getErrorMessage(err, "Unable to update egress"),
                        ),
                    },
                  )
                }
                options={[
                  { value: GROUP_EGRESS, label: "Provider pool group" },
                  { value: DIRECT_EGRESS, label: "Direct (no proxy)" },
                  ...pools.map((pool) => ({ value: pool.id, label: pool.label })),
                ]}
                style={{ minWidth: "190px" }}
              />
            </div>
          </KeyControls>
        </div>

        <div className="account-row-actions">
          <Button
            size="icon"
            variant="secondary"
            icon={<Activity size={12} />}
            label="Health"
            aria-label={`Health for ${label}`}
            onClick={() => setShowHistory(true)}
            title="View Health & Error History"
          />
          <Button
            size="icon"
            variant="secondary"
            icon={
              testQuota.isPending ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <FlaskConical size={12} />
              )
            }
            label={testQuota.isPending ? "Testing…" : "Test"}
            aria-label={`Test ${label}`}
            disabled={testQuota.isPending}
            onClick={handleTest}
            title="Refresh quota and health for this account"
          />
          <Button
            size="icon"
            variant="secondary"
            icon={<FlaskConical size={12} />}
            label="Probe"
            aria-label={`Probe ${label}`}
            onClick={() => setShowProbe(true)}
            title="Probe one model with this account"
          />
          <Button
            size="icon"
            variant="secondary"
            icon={disabled ? <LockOpen size={12} /> : <PowerOff size={12} />}
            label={disabled ? "Enable" : "Disable"}
            aria-label={disabled ? `Enable ${label}` : `Disable ${label}`}
            disabled={update.isPending}
            onClick={toggleEnabled}
            title={disabled ? "Enable account" : "Disable account"}
          />
          {onRelogin !== undefined && account.credentialKind === "oauth" ? (
            <Button
              size="icon"
              variant="secondary"
              icon={<RotateCcw size={12} className={reloginPending ? "animate-spin" : ""} />}
              label={reloginPending ? "Re-logging…" : "Relogin"}
              aria-label={`Relogin ${label}`}
              disabled={reloginPending}
              onClick={handleRelogin}
              title="Start a fresh OAuth login and replace this account's credential"
            />
          ) : null}
          {isRecoverable ? (
            <Button
              size="icon"
              variant="secondary"
              icon={<RotateCcw size={12} className={recover.isPending ? "animate-spin" : ""} />}
              label={recover.isPending ? "Recovering…" : "Recover"}
              aria-label={`Recover ${label}`}
              disabled={recover.isPending}
              onClick={() => recover.mutate({ providerId, accountId: account.id })}
              title="Clear cooldown / restore active status"
            />
          ) : null}
          {onLink !== undefined ? (
            <Button
              size="icon"
              variant="secondary"
              icon={<Link2 size={12} />}
              label="Link session"
              aria-label={`Link vendor session for ${label}`}
              onClick={() => onLink(account)}
              title={
                account.accountEmail
                  ? `Vendor session linked as ${account.accountEmail} — relink or refresh it`
                  : "Link the vendor dashboard session to read quota, check-in and stats"
              }
            />
          ) : null}
          {providerId === "freepi" && account.credentialKind === "api_key" ? (
            <span className="fp-key-actions">
              <a className="btn btn-secondary btn-sm" href={FREEPI_API_URL} target="_blank" rel="noopener noreferrer"
                title="View your keys on Freepi (opens in a new tab)">Show API key</a>
              {deleteButton}
            </span>
          ) : deleteButton}
        </div>
      </div>
      {showHistory && (
        <HealthEventsModal
          summary={{
            providerId,
            accountId: account.id,
            title: account.label || account.id.slice(0, 8),
            status: account.status,
            errorCategory: account.lastErrorCategory ?? undefined,
            errorMessage: account.lastError ?? undefined,
            statusDetail: account.cooldownUntil ? (
              <span style={{ fontSize: "11px", color: "var(--orange)" }}>
                {formatResetDistance(account.cooldownUntil)}
              </span>
            ) : undefined,
            emptyMessage: "Status transitions, rate limits, and auto-recoveries will appear here.",
          }}
          onClose={() => setShowHistory(false)}
        />
      )}
      {showProbe && (
        <AccountProbeDialog
          providerId={providerId}
          account={account}
          models={models}
          modelsLoading={modelsLoading}
          onClose={() => setShowProbe(false)}
        />
      )}
    </>
  );
}

type AccountSortKey = "createdAt" | "label" | "status" | "lastCheck";

const ACCOUNT_SORT_OPTIONS: ReadonlyArray<{ value: AccountSortKey; label: string }> = [
  { value: "createdAt", label: "Created" },
  { value: "label", label: "Name" },
  { value: "status", label: "Status" },
  { value: "lastCheck", label: "Last check" },
];

function compareAccounts(
  a: ProviderAccountResponse,
  b: ProviderAccountResponse,
  key: AccountSortKey,
): number {
  const stableTie = (left: ProviderAccountResponse, right: ProviderAccountResponse): number =>
    (left.label || left.id).localeCompare(right.label || right.id) ||
    left.createdAt.localeCompare(right.createdAt) ||
    left.id.localeCompare(right.id);
  if (key === "createdAt") {
    return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  }
  if (key === "label") return stableTie(a, b);
  if (key === "status") {
    const rank = accountStatusRank(a.status) - accountStatusRank(b.status);
    return rank !== 0 ? rank : stableTie(a, b);
  }
  const at = new Date(a.lastSuccessAt ?? a.createdAt).getTime();
  const bt = new Date(b.lastSuccessAt ?? b.createdAt).getTime();
  return bt - at || stableTie(a, b);
}
export function AccountsList({
  providerId,
  accounts,
  onDelete,
  showGrokProbe = false,
  grokProbePending = false,
  onGrokProbe,
  onRelogin,
  externalSelection,
}: {
  readonly providerId: string;
  readonly accounts: readonly ProviderAccountResponse[];
  readonly onDelete: (account: ProviderAccountResponse) => void;
  readonly showGrokProbe?: boolean;
  readonly grokProbePending?: boolean;
  readonly onGrokProbe?: () => void;
  readonly onRelogin?: (account: ProviderAccountResponse) => void;
  readonly externalSelection?: {
    readonly selected: ReadonlySet<string>;
    readonly onToggle: (accountId: string, next: boolean) => void;
  };
}): ReactNode {
  const queryClient = useQueryClient();
  const update = useUpdateProviderAccount();
  const recover = useRecoverAccount();
  const exportAccounts = useExportProviderAccounts();
  // Loaded once for the whole list rather than per row: the picker on every
  // account offers the same tenant pools.
  const poolsQuery = useNetworkPools();
  // One catalog query for the whole list: every row's probe dialog picks from
  // the same enabled models, so rows must not each fetch their own copy.
  const modelsQuery = useProviderModels(providerId);
  // Only xingchi accounts carry a vendor dashboard session behind them; every
  // other provider's credential is already the whole story.
  const isXingchi = providerId.trim().toLowerCase() === "xingchi";
  const singleFreepiKey = providerId === "freepi" && accounts.length === 1;
  const models = useMemo<readonly AccountProbeModel[]>(
    () => modelsQuery.data ?? [],
    [modelsQuery.data],
  );
  const poolOptions = useMemo<readonly NetworkPoolOption[]>(
    () => (poolsQuery.data ?? []).map((pool) => ({ id: pool.id, label: networkPoolLabel(pool) })),
    [poolsQuery.data],
  );
  const [query, setQuery] = useState("");
  const [linkTarget, setLinkTarget] = useState<ProviderAccountResponse | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const effectiveSelected = externalSelection?.selected ?? selected;
  const [sortKey, setSortKey] = useState<AccountSortKey>("createdAt");
  const [sortAsc, setSortAsc] = useState(true);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_ACCOUNTS_PAGE_SIZE);
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!normalizedQuery) return accounts;
    return accounts.filter((account) => {
      const haystack = `${account.label ?? ""} ${account.id} ${account.credentialKind} ${account.status}`.toLowerCase();
      return normalizedQuery.split(/\s+/).every((token) => haystack.includes(token));
    });
  }, [accounts, normalizedQuery]);

  const sorted = useMemo(() => {
    const copy = [...filtered];
    copy.sort((a, b) => (sortAsc ? 1 : -1) * compareAccounts(a, b, sortKey));
    return copy;
  }, [filtered, sortKey, sortAsc]);

  const totalAccounts = sorted.length;
  const totalPages = Math.max(1, Math.ceil(totalAccounts / pageSize));
  const currentPage = Math.min(Math.max(1, page), totalPages);

  const paginatedAccounts = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return sorted.slice(start, start + pageSize);
  }, [sorted, currentPage, pageSize]);

  const selectedAccounts = useMemo(
    () => accounts.filter((account) => effectiveSelected.has(account.id)),
    [accounts, effectiveSelected],
  );
  const allFilteredSelected =
    filtered.length > 0 && filtered.every((account) => effectiveSelected.has(account.id));

  const toggleSelect = (accountId: string, next: boolean) => {
    if (externalSelection) {
      externalSelection.onToggle(accountId, next);
      return;
    }
    setSelected((prev) => {
      const copy = new Set(prev);
      if (next) copy.add(accountId);
      else copy.delete(accountId);
      return copy;
    });
  };

  const toggleSelectAll = () => {
    if (externalSelection) {
      const nextSelected = toggleExternalAccountSelection(
        filtered.map((account) => account.id),
        effectiveSelected,
      );
      for (const account of filtered) {
        externalSelection.onToggle(account.id, nextSelected.has(account.id));
      }
      return;
    }
    setSelected((prev) => {
      const copy = new Set(prev);
      if (allFilteredSelected) {
        for (const account of filtered) copy.delete(account.id);
      } else {
        for (const account of filtered) copy.add(account.id);
      }
      return copy;
    });
  };

  const runBulk = async (label: string, fn: (account: ProviderAccountResponse) => Promise<unknown>) => {
    if (selectedAccounts.length === 0) return;
    setBulkBusy(true);
    const results = await Promise.allSettled(selectedAccounts.map((account) => fn(account)));
    const failed = results.filter((result) => result.status === "rejected").length;
    const ok = results.length - failed;
    setBulkBusy(false);
    if (failed === 0) {
      toast.success(`${label} complete`, `${ok} account${ok === 1 ? "" : "s"}`);
    } else {
      toast.error(`${label} partially failed`, `${ok} succeeded, ${failed} failed`);
    }
  };

  const bulkRecover = () =>
    runBulk("Recover", (account) =>
      recover.mutateAsync({ providerId, accountId: account.id }),
    );

  const bulkSetActive = (active: boolean) =>
    runBulk(active ? "Enable" : "Disable", (account) =>
      update.mutateAsync({
        providerId,
        accountId: account.id,
        request: { status: active ? "active" : "disabled" },
      }),
    );

  const bulkExport = async () => {
    if (selectedAccounts.length === 0) return;
    setBulkBusy(true);
    try {
      const body = await exportAccounts.mutateAsync({
        providerId,
        accountIds: selectedAccounts.map((account) => account.id),
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      downloadTextFile(
        `${providerId}-accounts-${stamp}.json`,
        JSON.stringify(body, null, 2),
        "application/json",
      );
      toast.success(
        "Accounts exported",
        `${body.accounts.length} account${body.accounts.length === 1 ? "" : "s"} — contains plaintext credentials`,
      );
    } catch (err) {
      toast.error(
        "Export failed",
        (err as { message?: string }).message ?? "Unable to export accounts",
      );
    } finally {
      setBulkBusy(false);
    }
  };

  const bulkDelete = async () => {
    await runBulk("Delete", async (account) => {
      // Shared accounts carry `tenant_id IS NULL` and live under the
      // global-admin route; the tenant-scoped path can never match them.
      const path =
        account.tenantId === null
          ? `/global/accounts/${encodeURIComponent(account.id)}`
          : `/accounts/${encodeURIComponent(account.id)}`;
      await consoleRequest(path, { method: "DELETE" });
      queryClient.removeQueries({ queryKey: queryKeys.quota.account(account.id), exact: true });
    });
    setSelected(new Set());
    setBulkDeleteOpen(false);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.providers.accounts(providerId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.providers.all }),
      queryClient.invalidateQueries({ queryKey: queryKeys.quota.all }),
    ]);
  };

  return (
    <Stack gap="8px">
      <div className="account-toolbar" style={singleFreepiKey ? { display: "none" } : undefined}>
        {accounts.length > ACCOUNTS_SEARCH_THRESHOLD ? (
          <div style={{ position: "relative", flex: "1 1 200px", minWidth: "160px" }}>
            <Search
              size={13}
              aria-hidden="true"
              style={{
                position: "absolute",
                left: "10px",
                top: "50%",
                transform: "translateY(-50%)",
                color: "var(--text-tertiary)",
                pointerEvents: "none",
              }}
            />
            <Input
              id="accounts-search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(1);
              }}
              placeholder="Search accounts..."
              aria-label="Search accounts"
              style={{ paddingLeft: "30px" }}
            />
          </div>
        ) : (
          <span />
        )}
        <label className="account-sort">
          <span>Sort</span>
          <Select
            size="sm"
            value={sortKey}
            onValueChange={(value) => {
              setSortKey(value as AccountSortKey);
              setPage(1);
            }}
            options={ACCOUNT_SORT_OPTIONS}
            aria-label="Sort accounts by"
            style={{ minWidth: "120px" }}
          />
          <button
            type="button"
            className="account-sort-dir"
            onClick={() => {
              setSortAsc((asc) => !asc);
              setPage(1);
            }}
            aria-label={sortAsc ? "Sort ascending" : "Sort descending"}
            title={sortAsc ? "Ascending" : "Descending"}
          >
            {sortAsc ? "▲" : "▼"}
          </button>
        </label>
        {showGrokProbe ? (
          <Button
            size="sm"
            variant="secondary"
            icon={<FlaskConical size={12} className={grokProbePending ? "animate-spin" : ""} />}
            disabled={grokProbePending || accounts.length === 0}
            onClick={onGrokProbe}
            title="Probe every Grok account with 4.6 high reasoning"
          >
            {grokProbePending ? "Testing…" : "Test 407"}
          </Button>
        ) : null}
        <label className="account-select-all">
          <input
            type="checkbox"
            checked={allFilteredSelected}
            onChange={toggleSelectAll}
            aria-label="Select all accounts"
            style={{ cursor: "pointer" }}
          />
          <span>All</span>
        </label>
      </div>

      {selectedAccounts.length > 0 ? (
        <div
          className="account-bulkbar"
          style={{ position: "sticky", top: "var(--topbar-height)", zIndex: 15 }}
        >
          <span style={{ fontSize: "11.5px", fontWeight: 600 }}>
            {selectedAccounts.length} selected
          </span>
          <Inline gap="6px" style={{ flexWrap: "wrap", marginLeft: "auto" }}>
            <Button size="sm" variant="secondary" icon={<RotateCcw size={12} />} disabled={bulkBusy} onClick={bulkRecover}>
              Recover
            </Button>
            <Button size="sm" variant="secondary" icon={<LockOpen size={12} />} disabled={bulkBusy} onClick={() => bulkSetActive(true)}>
              Enable
            </Button>
            <Button size="sm" variant="secondary" icon={<PowerOff size={12} />} disabled={bulkBusy} onClick={() => bulkSetActive(false)}>
              Disable
            </Button>
            <Button size="sm" variant="secondary" icon={<Download size={12} />} disabled={bulkBusy} onClick={bulkExport}>
              Export JSON
            </Button>
            <Button size="sm" variant="danger" icon={<Trash2 size={12} />} disabled={bulkBusy} onClick={() => setBulkDeleteOpen(true)}>
              Delete
            </Button>
            <Button size="sm" variant="ghost" disabled={bulkBusy} onClick={() => setSelected(new Set())}>
              Clear
            </Button>
          </Inline>
        </div>
      ) : null}

      <div className="account-list" role="list" aria-label="Provider accounts">
        {paginatedAccounts.map((account) => (
          <AccountRow
            key={account.id}
            providerId={providerId}
            account={account}
            pools={poolOptions}
            selected={effectiveSelected.has(account.id)}
            onToggleSelect={toggleSelect}
            onDelete={onDelete}
            onRelogin={onRelogin}
            {...(isXingchi ? { onLink: setLinkTarget } : {})}
            models={models}
            modelsLoading={modelsQuery.isPending}
          />
        ))}
      </div>
      <div
        style={{
          display: singleFreepiKey ? "none" : "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "8px",
          fontSize: "11px",
          color: "var(--text-tertiary)",
          paddingTop: "4px",
        }}
      >
        <span>
          Showing {totalAccounts === 0 ? 0 : (currentPage - 1) * pageSize + 1}–
          {Math.min(currentPage * pageSize, totalAccounts)} of {totalAccounts} account
          {totalAccounts === 1 ? "" : "s"}
          {normalizedQuery ? ` (filtered from ${accounts.length})` : ""}
        </span>

        {totalPages > 1 || accounts.length > DEFAULT_ACCOUNTS_PAGE_SIZE ? (
          <Inline gap="8px" align="center" style={{ marginLeft: "auto" }}>
            <Select
              size="sm"
              value={String(pageSize)}
              onValueChange={(val) => {
                setPageSize(Number(val));
                setPage(1);
              }}
              options={ACCOUNTS_PAGE_SIZE_OPTIONS}
              aria-label="Accounts per page"
              style={{ minWidth: "105px" }}
            />
            {totalPages > 1 && (
              <Inline gap="4px" align="center">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={currentPage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  icon={<ChevronLeft size={12} />}
                  aria-label="Previous page"
                >
                  Prev
                </Button>
                <span style={{ padding: "0 6px", fontWeight: 600, color: "var(--text-secondary)" }}>
                  {currentPage} / {totalPages}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={currentPage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  aria-label="Next page"
                  style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}
                >
                  <span>Next</span>
                  <ChevronRight size={12} />
                </Button>
              </Inline>
            )}
          </Inline>
        ) : null}
      </div>

      <ConfirmDialog
        open={bulkDeleteOpen}
        onClose={() => {
          if (!bulkBusy) setBulkDeleteOpen(false);
        }}
        onConfirm={bulkDelete}
        title={`Delete ${selectedAccounts.length} account${selectedAccounts.length === 1 ? "" : "s"}?`}
        message="This permanently removes the selected accounts and their credentials. This cannot be undone."
        confirmLabel="Delete"
        danger
      />
      <XingchiLinkSessionDialog
        open={linkTarget !== null}
        providerAccountId={linkTarget?.id ?? null}
        defaultEmail={linkTarget?.accountEmail ?? null}
        onClose={() => setLinkTarget(null)}
        onLinked={() => {
          setLinkTarget(null);
          void queryClient.invalidateQueries({ queryKey: queryKeys.providers.accounts(providerId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.quota.all });
        }}
      />
    </Stack>
  );
}



export function AddAccountModal({
  providerId,
  accounts,
  onClose,
}: {
  readonly providerId: string;
  readonly accounts: readonly ProviderAccountResponse[];
  readonly onClose: () => void;
}): ReactNode {
  const create = useCreateProviderAccount();
  const [label, setLabel] = useState("");
  const [secret, setSecret] = useState("");
  const [batchSubmitting, setBatchSubmitting] = useState(false);
  const [createdAccount, setCreatedAccount] = useState<ProviderAccountResponse | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [egress, setEgress] = useState(GROUP_EGRESS);
  const poolsQuery = useNetworkPools();
  const poolOptions = useMemo<readonly NetworkPoolOption[]>(
    () => (poolsQuery.data ?? []).map((pool) => ({ id: pool.id, label: networkPoolLabel(pool) })),
    [poolsQuery.data],
  );
  // Applies to every credential in a batch, so pasting N keys behind one proxy
  // does not require editing N accounts afterwards. The group choice serializes
  // to an explicit `networkPoolId: null`, which is the server's own default.
  const egressRequest = accountEgressPatch(egress);

  const batchImport = useImportXingchiAccountsBatch();
  // Xingchi is the one provider whose account is a triple, not a secret: the
  // `sk-` key routes inference, while quota and the daily check-in answer 401
  // without the dashboard session. A paste there is therefore parsed as
  // key + access + refresh and imported through the batch route, which
  // validates each session and binds it in the same write. Every other provider
  // keeps the generic single-or-batch credential path.
  const isXingchi = providerId === "xingchi";
  const xingchiEntries = isXingchi ? parseXingchiCredentialBatch(secret) : [];
  const entries = isXingchi ? [] : parseCredentialBatch(secret);
  const isBatch = entries.length > 1 || xingchiEntries.length > 1;
  const singleEntry = entries.length === 1 ? entries[0] : undefined;
  const isOAuthDetected = singleEntry?.kind === "oauth";
  const existingNames = accounts.map((account) => account.label);
  const batchNames = isBatch ? assignAccountNames(entries, providerId, existingNames) : [];
  const submitting = create.isPending || batchSubmitting || batchImport.isPending;
  const pastedCount = isXingchi ? xingchiEntries.length : entries.length;
  const sessionsMissing = xingchiEntries.filter((entry) => !isCompleteXingchiEntry(entry)).length;

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      setSecret(text);
      if (isXingchi) {
        const parsed = parseXingchiCredentialBatch(text);
        const complete = parsed.filter(isCompleteXingchiEntry).length;
        toast.success(
          "Pasted from clipboard",
          parsed.length === 0
            ? "No Xingchi credentials found in that paste"
            : `${parsed.length} account${parsed.length === 1 ? "" : "s"} · ${complete} with session`,
        );
        return;
      }
      const parsed = parseCredentialBatch(text);
      if (parsed.length > 1) {
        toast.success("Pasted from clipboard", `Detected ${parsed.length} credentials`);
      } else {
        const kind = parsed[0]?.kind ?? "api_key";
        toast.success(
          "Pasted from clipboard",
          kind === "oauth" ? "Detected: OAuth export" : "Detected: API key",
        );
      }
    } catch {
      toast.error("Clipboard access denied");
    }
  };

  const submitXingchiBatch = async () => {
    if (xingchiEntries.length === 0) return;
    try {
      const result = await batchImport.mutateAsync({
        accounts: xingchiEntries.map((entry, index) => ({
          apiKey: entry.apiKey,
          ...(entry.accessToken !== undefined ? { accessToken: entry.accessToken } : {}),
          ...(entry.refreshToken !== undefined ? { refreshToken: entry.refreshToken } : {}),
          label: entry.identity ?? (label.trim() || `xingchi-${index + 1}`),
        })),
      });
      const skipped = result.duplicates + result.failed;
      if (result.imported > 0) {
        toast.success(
          `${result.imported} account${result.imported === 1 ? "" : "s"} added`,
          [
            skipped > 0 ? `${skipped} skipped` : null,
            result.sessionRejected > 0
              ? `${result.sessionRejected} without a usable session`
              : null,
          ].filter((part): part is string => part !== null).join(" · ") || undefined,
        );
      }
      const problems = result.rows.filter((row) => row.reason !== undefined);
      if (problems.length > 0) {
        toast.error(
          `${problems.length} account${problems.length === 1 ? "" : "s"} need attention`,
          problems.slice(0, 3).map((row) => `${row.label}: ${row.reason}`).join("\n"),
        );
      }
      if (result.failed === 0) onClose();
    } catch (err) {
      toast.error(
        "Batch import failed",
        (err as { message?: string }).message ?? "The accounts could not be imported",
      );
    }
  };

  const handleSubmit = async () => {
    if (isXingchi) {
      await submitXingchiBatch();
      return;
    }
    if (entries.length === 0) return;
    if (entries.length === 1) {
      const entry = entries[0] as ParsedCredentialEntry;
      create.mutate(
        {
          providerId,
          request: {
            label: (label.trim() || entry.identity) ?? undefined,
            credentialKind: entry.kind,
            secret: entry.value,
            ...egressRequest,
          },
        },
        {
          onSuccess: (account) => {
            toast.success(
              "Account connected",
              `New ${entry.kind === "oauth" ? "OAuth" : "API key"} account registered successfully`,
            );
            // Xingchi keys route inference only; offer the session link that
            // unlocks quota/check-in, without blocking the add flow.
            if (providerId === "xingchi" && entry.kind === "api_key") {
              setCreatedAccount(account);
              return;
            }
            onClose();
          },
          onError: (err) =>
            toast.error(
              "Failed to add account",
              (err as { message?: string }).message ?? "Invalid credentials",
            ),
        },
      );
      return;
    }

    setBatchSubmitting(true);
    let created = 0;
    const failed: string[] = [];
    for (const [index, entry] of entries.entries()) {
      const name = batchNames[index] as string;
      try {
        await create.mutateAsync({
          providerId,
          request: { label: name, credentialKind: entry.kind, secret: entry.value, ...egressRequest },
        });
        created += 1;
      } catch (err) {
        failed.push(`${name}: ${(err as { message?: string }).message ?? "Invalid credentials"}`);
      }
    }
    setBatchSubmitting(false);
    if (created > 0) {
      toast.success(
        `${created} account${created === 1 ? "" : "s"} added`,
        failed.length > 0 ? `${failed.length} skipped` : undefined,
      );
    }
    if (failed.length > 0) {
      toast.error(
        `${failed.length} account${failed.length === 1 ? "" : "s"} failed`,
        failed.slice(0, 3).join("\n"),
      );
    }
    if (failed.length === 0) onClose();
  };

  return (
    <Dialog
      open={true}
      onClose={onClose}
      title={isXingchi ? "Add Xingchi accounts (key + session)" : "Add Account (API key / JSON)"}
      width={560}
    >
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "10px",
        }}
      >
        {createdAccount !== null ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "6px",
              padding: "10px 12px",
              border: "1px solid var(--inner-border)",
              borderRadius: "10px",
              background: "var(--surface-2)",
            }}
          >
            <span style={{ fontSize: "12.5px", fontWeight: 600, color: "var(--text-primary)" }}>
              Add vendor session to see quota/check-in
            </span>
            <span style={{ fontSize: "11.5px", color: "var(--text-secondary)" }}>
              The key routes inference; the vendor&apos;s quota and daily check-in need a dashboard
              session for this account.
            </span>
            <Inline gap="8px">
              <Button variant="primary" size="sm" onClick={() => setLinkOpen(true)}>
                Link session
              </Button>
              <Button variant="secondary" size="sm" onClick={onClose}>
                Later
              </Button>
            </Inline>
          </div>
        ) : null}
        {!isBatch && !isXingchi && (
          <Input
            label="Account label (optional)"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder={singleEntry?.identity ?? `${providerId} account`}
          />
        )}
        {isXingchi ? (
          <span style={{ fontSize: "11.5px", color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Paste one block per account: <code>api_key</code>, <code>access_token</code> and
            <code> refresh_token</code>. The export the signup runner writes, a JSON array of those
            three fields, or bare keys all parse. Each session is validated against the vendor and
            bound to its key, so quota and the daily check-in work immediately.
          </span>
        ) : null}
        <Stack gap="4px" style={isXingchi ? { display: "none" } : undefined}>
          <Select
            id="add-account-egress"
            label="Egress"
            value={egress}
            onValueChange={setEgress}
            options={[
              { value: GROUP_EGRESS, label: "Provider pool group" },
              { value: DIRECT_EGRESS, label: "Direct (no proxy)" },
              ...poolOptions.map((pool) => ({ value: pool.id, label: pool.label })),
            ]}
          />
          <span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
            {egressHint(egress)}
            {isBatch ? " Applies to every pasted credential." : ""}
          </span>
        </Stack>
        <Stack gap="6px" style={{ minWidth: 0 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
            }}
          >
            <label style={{ fontSize: "12px", fontWeight: 600, color: "var(--text-secondary)" }}>
              {isXingchi
                ? "api_key + access_token + refresh_token — one block per account"
                : "API key, OAuth token, or exported JSON — one or many"}
            </label>
            {isXingchi ? (
              xingchiEntries.length > 0 ? (
                <Badge tone={sessionsMissing > 0 ? "warn" : "accent"}>
                  Detected: {xingchiEntries.length} account{xingchiEntries.length === 1 ? "" : "s"}
                  {sessionsMissing > 0 ? ` · ${sessionsMissing} key-only` : ""}
                </Badge>
              ) : null
            ) : isBatch ? (
              <Badge tone="accent">Detected: {entries.length} accounts</Badge>
            ) : (
              singleEntry && (
                <Badge tone={isOAuthDetected ? "accent" : "default"}>
                  Detected: {isOAuthDetected ? "OAuth" : "API key"}
                  {singleEntry.identity ? ` · ${singleEntry.identity}` : ""}
                </Badge>
              )
            )}
          </div>
          <Inline gap="8px" align="flex-start" style={{ minWidth: 0 }}>
            <textarea
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
              placeholder={isXingchi
                ? "api_key: sk-…\naccess_token: eyJ…\nrefresh_token: rt_…\n\n(repeat per account — blank lines optional)"
                : "Paste one credential, or many — one per line, a JSON array, or newline-delimited OAuth exports. Kind and account naming are detected automatically…"}
              rows={6}
              spellCheck={false}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: "130px",
                borderRadius: "10px",
                border: "1px solid var(--inner-border)",
                background: "var(--input-bg)",
                padding: "10px 12px",
                fontFamily: "var(--font-mono)",
                fontSize: "12px",
                color: "var(--text-primary)",
                resize: "vertical",
                boxSizing: "border-box",
              }}
            />
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void handlePaste()}
              style={{ flexShrink: 0 }}
            >
              Paste
            </Button>
          </Inline>
        </Stack>
        {isXingchi && xingchiEntries.length > 0 && (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "4px",
              maxHeight: "150px",
              overflowY: "auto",
              borderRadius: "10px",
              border: "1px solid var(--inner-border)",
              background: "var(--surface-2)",
              padding: "8px 10px",
            }}
          >
            {xingchiEntries.map((entry, index) => (
              // eslint-disable-next-line react/no-array-index-key
              <div
                key={index}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  fontSize: "11.5px",
                }}
              >
                <span className="truncate" style={{ minWidth: 0 }}>
                  {entry.identity ?? `${entry.apiKey.slice(0, 10)}…${entry.apiKey.slice(-6)}`}
                </span>
                <Badge tone={isCompleteXingchiEntry(entry) ? "accent" : "warn"}>
                  {isCompleteXingchiEntry(entry)
                    ? entry.refreshToken === undefined
                      ? "Session (no refresh)"
                      : "Key + session"
                    : "Key only"}
                </Badge>
              </div>
            ))}
          </div>
        )}
        {!isXingchi && isBatch && (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "4px",
              maxHeight: "150px",
              overflowY: "auto",
              borderRadius: "10px",
              border: "1px solid var(--inner-border)",
              background: "var(--surface-2)",
              padding: "8px 10px",
            }}
          >
            {entries.map((entry, index) => (
              // eslint-disable-next-line react/no-array-index-key
              <div
                key={index}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  fontSize: "11.5px",
                }}
              >
                <span className="truncate" style={{ minWidth: 0 }}>
                  {batchNames[index]}
                </span>
                <Badge tone={entry.kind === "oauth" ? "accent" : "default"}>
                  {entry.kind === "oauth" ? "OAuth" : "API key"}
                </Badge>
              </div>
            ))}
          </div>
        )}
        <Inline justify="flex-end" gap="8px" style={{ marginTop: "6px" }}>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={submitting || pastedCount === 0}
            onClick={() => void handleSubmit()}
          >
            {submitting
              ? "Connecting..."
              : pastedCount > 1
                ? `Add ${pastedCount} Accounts`
                : "Add Account"}
          </Button>
        </Inline>
      </div>
      <XingchiLinkSessionDialog
        open={linkOpen && createdAccount !== null}
        providerAccountId={createdAccount?.id ?? null}
        defaultEmail={createdAccount?.accountEmail ?? null}
        onClose={() => setLinkOpen(false)}
        onLinked={() => {
          setLinkOpen(false);
          setCreatedAccount(null);
          onClose();
        }}
      />
    </Dialog>
  );
}
