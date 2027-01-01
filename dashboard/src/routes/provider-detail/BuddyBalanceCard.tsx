/**
 * WorkBuddy / CodeBuddy balance and daily check-in card.
 *
 * Mirrors the Xingchi balance card's shape: one summary strip (total credits,
 * claimed count, auto-claim state), one row per account with its remaining
 * credits and a live check-in badge, and per-row / bulk claim buttons. Every
 * number comes from the vendor itself (`GET /accounts/:id/buddy-balance`),
 * not from the gateway's UTC ledger, so a fresh vendor-day grant never shows
 * "checked in" while the account is still claimable.
 */
import { CalendarCheck, Check, Coins, Loader2, Power, RefreshCw } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useQueries, useQuery, useQueryClient, type QueryFunctionContext } from "@tanstack/react-query";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardBody, CardHeader } from "../../components/ui/card";
import { Inline } from "../../components/ui/inline";
import { consoleRequest } from "../../lib/api";
import { querySignal } from "../../lib/hooks/common";
import { queryKeys } from "../../lib/query-keys";
import { toast } from "../../lib/toast";

const BUDDY_BALANCE_PROVIDER_IDS: Readonly<Record<string, true>> = {
  workbuddy: true,
  cb: true,
  cbcn: true,
};

export function supportsBuddyBalance(providerId: string): boolean {
  return BUDDY_BALANCE_PROVIDER_IDS[providerId.trim().toLowerCase()] === true;
}

export interface BuddyBalanceResponse {
  readonly ok: boolean;
  readonly accountId: string;
  readonly totalRemaining: number;
  readonly totalLimit: number;
  readonly dailyCredit: number | null;
  readonly nearestExpiry: string | null;
  readonly packs: ReadonlyArray<{
    readonly label: string;
    readonly remaining: number;
    readonly limit: number;
    readonly expiresAt: string | null;
    readonly recurring: boolean;
  }>;
  readonly checkin: {
    readonly state: "completed" | "due" | "unavailable" | "error";
    readonly streakDays: number | null;
    readonly error: string | null;
    readonly lastCredit: number | null;
  };
  readonly quotaError: string | null;
}

interface CheckinTriggerResponse {
  readonly ok: boolean;
  readonly message?: string;
  readonly data?: {
    readonly state?: string;
    readonly credit?: number | null;
    readonly streakDays?: number | null;
  };
}

interface AutoClaimStatus {
  readonly timerEnabled: boolean;
  readonly serviceActive: boolean;
}

function formatCredits(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(2);
}

function checkinBadge(
  state: BuddyBalanceResponse["checkin"]["state"] | undefined,
  streakDays: number | null | undefined,
): { tone: "ok" | "warn" | "disabled" | "err"; text: string } {
  if (state === "completed") {
    return {
      tone: "ok",
      text: streakDays && streakDays > 0 ? `Checked in · streak ${streakDays}` : "Checked in today",
    };
  }
  if (state === "due") return { tone: "warn", text: "Not claimed" };
  if (state === "error") return { tone: "err", text: "Status error" };
  return { tone: "disabled", text: "Status unknown" };
}

export function formatRelativeShort(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const diffMs = t - Date.now();
  if (diffMs <= 0) return "expired";
  const hours = diffMs / 3_600_000;
  if (hours < 1) return `in ${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `in ${Math.round(hours)}h`;
  return `in ${Math.round(hours / 24)}d`;
}

export function BuddyBalanceRow({
  account,
  data,
  isPending,
  busy,
  onCheckin,
}: {
  readonly account: { readonly id: string; readonly label: string; readonly status: string };
  readonly data: BuddyBalanceResponse | undefined;
  readonly isPending: boolean;
  readonly busy: boolean;
  readonly onCheckin: (accountId: string) => void;
}): ReactNode {
  const badge = checkinBadge(data?.checkin.state, data?.checkin.streakDays);
  const settled = data?.checkin.state === "completed";
  const disabled = account.status !== "active";
  const expiry = formatRelativeShort(data?.nearestExpiry);

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
        padding: "9px 12px",
        border: "1px solid var(--border)",
        borderRadius: "8px",
        background: "var(--surface-2)",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "3px", minWidth: 0 }}>
        <span
          style={{
            fontSize: "13px",
            fontWeight: 500,
            color: "var(--text-primary)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
          title={account.label}
        >
          {account.label}
        </span>
        <Inline gap="6px">
          {disabled ? <Badge tone="disabled">{account.status}</Badge> : null}
          {data === undefined ? null : <Badge tone={badge.tone}>{badge.text}</Badge>}
          {data?.checkin.lastCredit != null ? (
            <span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
              last +{formatCredits(data.checkin.lastCredit)}
            </span>
          ) : null}
          {data?.quotaError ? (
            <span style={{ fontSize: "11px", color: "var(--text-secondary)" }} title={data.quotaError}>
              balance read error
            </span>
          ) : null}
        </Inline>
      </div>

      <Inline gap="14px">
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "1px" }}>
          {isPending && data === undefined ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "var(--text-secondary)" }}>
              <Loader2 size={12} className="animate-spin" /> Reading…
            </span>
          ) : (
            <span
              style={{
                fontSize: "14px",
                fontWeight: 600,
                color: "var(--text-primary)",
                fontVariantNumeric: "tabular-nums",
              }}
              title={
                data
                  ? `${data.packs.map((p) => `${p.label}: ${formatCredits(p.remaining)}/${formatCredits(p.limit)}`).join(", ")}`
                  : undefined
              }
            >
              {data ? formatCredits(data.totalRemaining) : "—"}
              <span style={{ fontSize: "11px", fontWeight: 500, color: "var(--text-tertiary)", marginLeft: "4px" }}>
                credits
              </span>
            </span>
          )}
          <span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
            {data?.dailyCredit != null ? `daily +${formatCredits(data.dailyCredit)}` : `${formatCredits(data?.totalLimit)} total`}
            {expiry ? ` · exp ${expiry}` : ""}
          </span>
        </div>
        <Button
          variant={settled ? "secondary" : "primary"}
          size="sm"
          icon={busy ? <Loader2 size={13} className="animate-spin" /> : settled ? <Check size={13} /> : <CalendarCheck size={13} />}
          disabled={busy || disabled}
          onClick={() => onCheckin(account.id)}
          title={settled ? "Already checked in with the vendor — click to re-check" : `Claim today's daily credit for ${account.label}`}
        >
          {busy ? "Checking…" : settled ? "Checked in" : "Check in"}
        </Button>
      </Inline>
    </div>
  );
}

export function BuddyBalanceCard({
  providerId,
  accounts,
}: {
  readonly providerId: string;
  readonly accounts: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly status: string;
  }>;
}): ReactNode {
  const queryClient = useQueryClient();
  const [claimingIds, setClaimingIds] = useState<ReadonlySet<string>>(new Set());
  const [claimAllBusy, setClaimAllBusy] = useState(false);

  const balanceQueries = useQueries({
    queries: accounts.map((account) => ({
      queryKey: queryKeys.quota.buddyBalance(account.id),
      queryFn: (context: QueryFunctionContext) =>
        consoleRequest<BuddyBalanceResponse>(
          `/accounts/${encodeURIComponent(account.id)}/buddy-balance`,
          { signal: querySignal(context) },
        ),
      enabled: Boolean(account.id),
      refetchInterval: 60_000,
      refetchIntervalInBackground: false,
      staleTime: 20_000,
      retry: false,
    })),
  });

  const autoClaimQuery = useQueryAutoClaim(providerId);

  const runCheckin = async (accountIds: string[]): Promise<void> => {
    if (accountIds.length === 0) return;
    setClaimingIds(new Set(accountIds));
    if (accountIds.length > 1) setClaimAllBusy(true);
    let claimedCount = 0;
    let alreadyCount = 0;
    let failCount = 0;
    for (const id of accountIds) {
      try {
        const result = await consoleRequest<CheckinTriggerResponse>(
          `/accounts/${encodeURIComponent(id)}/checkin`,
          { method: "POST" },
        );
        if (result.data?.state === "claimed") claimedCount += 1;
        else if (result.data?.state === "already_claimed" || result.ok) alreadyCount += 1;
        else failCount += 1;
      } catch {
        failCount += 1;
      }
    }
    await Promise.all([
      ...accounts.map((a) => queryClient.invalidateQueries({ queryKey: queryKeys.quota.buddyBalance(a.id) })),
      queryClient.invalidateQueries({ queryKey: queryKeys.quota.all }),
      queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all }),
    ]);
    setClaimingIds(new Set());
    setClaimAllBusy(false);
    if (failCount === 0) {
      toast.success(
        "Daily check-in",
        claimedCount > 0
          ? `Claimed ${claimedCount} account(s), ${alreadyCount} already claimed`
          : `Already checked in (${alreadyCount} account(s))`,
      );
    } else {
      toast.error("Daily check-in", `${failCount} account(s) failed, ${claimedCount} claimed`);
    }
  };

  if (!supportsBuddyBalance(providerId)) return null;

  let totalCredits = 0;
  let counted = 0;
  let completedCount = 0;
  let dueCount = 0;
  for (const q of balanceQueries) {
    const d = q.data;
    if (!d) continue;
    totalCredits += d.totalRemaining;
    counted += 1;
    if (d.checkin.state === "completed") completedCount += 1;
    if (d.checkin.state === "due") dueCount += 1;
  }
  const activeIds = accounts.filter((a) => a.status === "active").map((a) => a.id);
  const refreshing = balanceQueries.some((q) => q.isFetching);

  return (
    <Card>
      <CardHeader
        title="WorkBuddy credits & daily check-in"
        subtitle="Live credit balance and today's check-in status from the vendor"
        icon={<Coins size={16} />}
        action={
          <Inline gap="8px">
            {autoClaimQuery.data ? (
              <Badge tone={autoClaimQuery.data.timerEnabled && autoClaimQuery.data.serviceActive ? "ok" : "warn"}>
                <Power size={10} style={{ marginRight: 4, verticalAlign: "-1px" }} />
                Auto daily {autoClaimQuery.data.timerEnabled && autoClaimQuery.data.serviceActive ? "on" : "off"}
              </Badge>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw size={13} className={refreshing ? "animate-spin" : ""} />}
              disabled={refreshing || accounts.length === 0}
              onClick={() => {
                void Promise.all(
                  accounts.map((a) =>
                    queryClient.invalidateQueries({ queryKey: queryKeys.quota.buddyBalance(a.id) }),
                  ),
                );
              }}
              title="Re-read every account's credits and check-in status from the vendor"
            >
              Refresh
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={claimAllBusy ? <Loader2 size={13} className="animate-spin" /> : <CalendarCheck size={13} />}
              disabled={claimAllBusy || dueCount === 0}
              onClick={() => void runCheckin(accounts.filter((a) => a.status === "active").map((a) => a.id))}
              title="Run today's check-in for every active account"
            >
              {dueCount > 0 ? `Check in all (${dueCount})` : "Check in all"}
            </Button>
          </Inline>
        }
      />
      <CardBody>
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              padding: "10px 12px",
              borderRadius: "8px",
              border: "1px solid var(--border-strong)",
              background: "var(--surface-muted)",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
              <span style={{ fontSize: "13px", fontWeight: 600, color: "var(--text-primary)", fontVariantNumeric: "tabular-nums" }}>
                Total credits {counted > 0 ? formatCredits(Math.round(totalCredits * 100) / 100) : "—"}
              </span>
              <span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
                {counted}/{accounts.length} accounts read
                {counted < accounts.length ? " · partial sum" : ""}
              </span>
            </div>
            <Inline gap="6px">
              <Badge tone="ok">{completedCount} claimed</Badge>
              {dueCount > 0 ? <Badge tone="warn">{dueCount} due</Badge> : null}
            </Inline>
          </div>

          {accounts.length === 0 ? (
            <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-secondary)" }}>
              No account connected yet.
            </p>
          ) : (
            <div style={{ display: "grid", gap: "8px" }}>
              {accounts.map((account, idx) => (
                <BuddyBalanceRow
                  key={account.id}
                  account={account}
                  data={balanceQueries[idx]?.data}
                  isPending={balanceQueries[idx]?.isPending ?? false}
                  busy={claimingIds.has(account.id)}
                  onCheckin={(id) => void runCheckin([id])}
                />
              ))}
            </div>
          )}
          {activeIds.length > 0 && dueCount === 0 && completedCount === accounts.length ? (
            <p style={{ margin: 0, fontSize: "11px", color: "var(--text-tertiary)" }}>
              Every active account is checked in with the vendor today.
            </p>
          ) : null}
        </div>
      </CardBody>
    </Card>
  );
}

function useQueryAutoClaim(providerId: string) {
  return useQuery({
    queryKey: ["console", "quota", "workbuddy-auto-claim-status"] as const,
    queryFn: async (): Promise<AutoClaimStatus | null> => {
      try {
        return await consoleRequest<AutoClaimStatus>("/quota/workbuddy-auto-claim-status");
      } catch {
        return null;
      }
    },
    enabled: supportsBuddyBalance(providerId),
    staleTime: 60_000,
    retry: false,
  });
}

