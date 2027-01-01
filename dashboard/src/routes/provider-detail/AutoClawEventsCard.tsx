import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronRight, Crown, Sparkles } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Badge } from "../../components/ui/badge";
import { Card, CardBody, CardHeader } from "../../components/ui/card";
import { consoleRequest } from "../../lib/api";
import { querySignal } from "../../lib/hooks/common";
import type { WorkBuddyEventItem } from "./BuddyEventsCard";

interface AutoClawStreakDay {
  readonly date: string;
  readonly label: string;
  readonly amount: number;
  readonly bonusAmount: number;
  readonly status: string;
}

interface AutoClawModelEntry {
  readonly id: string;
  readonly routerModelId: string;
  readonly name: string;
  readonly usageTier: string;
  readonly costFactor: number | null;
  readonly promoBadge: string | null;
  readonly contextWindow: number;
  readonly contextOptions: readonly number[];
}

interface AutoClawEventsResponse {
  readonly ok: boolean;
  readonly fetchedAt: string;
  readonly error: string | null;
  readonly checkin: {
    readonly dailyAmount: number;
    readonly currentStreakDays: number;
    readonly totalStreakWindow: number;
    readonly nextBonusDay: number | null;
    readonly nextBonusAmount: number;
    readonly days: readonly AutoClawStreakDay[];
    readonly validUntilIso: string | null;
    readonly validDaysText: string;
    readonly vipText: string | null;
    readonly identityTier: string | null;
  } | null;
  readonly accountSummary: {
    readonly total: number;
    readonly claimed: number;
    readonly unclaimed: number;
    readonly failed: number;
    readonly unclaimedAccountIds: readonly string[];
  };
  readonly models: readonly AutoClawModelEntry[];
  readonly events: readonly WorkBuddyEventItem[];
}

export function supportsAutoClawEvents(providerId: string): boolean {
  return providerId.trim().toLowerCase() === "autoclaw";
}

export function useAutoClawEvents(providerId: string) {
  return useQuery({
    queryKey: ["console", "quota", "autoclaw-events"] as const,
    queryFn: (context) =>
      consoleRequest<AutoClawEventsResponse>("/quota/autoclaw-events", {
        signal: querySignal(context),
      }),
    enabled: supportsAutoClawEvents(providerId),
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: false,
  });
}

function EventRow({ event }: { readonly event: WorkBuddyEventItem }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: "8px",
        background: "var(--surface-2)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          padding: "10px 12px",
          background: "transparent",
          border: "none",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "3px", minWidth: 0 }}>
          <span style={{ fontSize: "12.5px", fontWeight: 600, color: "var(--text-primary)" }}>{event.title}</span>
          <span style={{ fontSize: "11.5px", color: "var(--text-secondary)" }}>{event.summary}</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
          <Badge tone={event.badgeTone}>{event.badgeLabel}</Badge>
          {open ? <ChevronDown size={14} color="var(--text-secondary)" /> : <ChevronRight size={14} color="var(--text-secondary)" />}
        </div>
      </button>
      {open ? (
        <div style={{ padding: "0 12px 10px", display: "flex", flexDirection: "column", gap: "4px" }}>
          {event.details.map((line) => (
            <div key={line} style={{ fontSize: "11.5px", color: "var(--text-secondary)" }}>
              • {line}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function AutoClawEventsCard({ providerId }: { readonly providerId: string }): ReactNode {
  const q = useAutoClawEvents(providerId);
  const qc = useQueryClient();
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimNotice, setClaimNotice] = useState<string | null>(null);

  if (!supportsAutoClawEvents(providerId)) return null;

  const data = q.data;
  const ci = data?.checkin ?? null;
  const summary = data?.accountSummary;
  const promoModels = (data?.models ?? []).filter((m) => m.promoBadge !== null);

  const claimAllUnclaimed = async (): Promise<void> => {
    const ids = data?.accountSummary.unclaimedAccountIds ?? [];
    if (ids.length === 0) return;
    setClaimBusy(true);
    setClaimNotice(null);
    try {
      let okCount = 0;
      for (const id of ids) {
        try {
          await consoleRequest(`/accounts/${encodeURIComponent(id)}/checkin`, { method: "POST", body: JSON.stringify({}) });
          okCount += 1;
        } catch {
          // keep going for remaining accounts
        }
      }
      setClaimNotice(`Claimed ${okCount}/${ids.length} account(s). Refreshing…`);
      await qc.invalidateQueries({ queryKey: ["console", "quota", "autoclaw-events"] });
    } finally {
      setClaimBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="AutoClaw events & daily check-in"
        subtitle="Daily 300-credit streak, milestone bonuses and live model promotions"
        icon={<Sparkles size={16} />}
        action={
          summary ? (
            <Badge tone={summary.unclaimed === 0 && summary.failed === 0 ? "ok" : "purple"}>
              {summary.claimed}/{summary.total} accounts claimed
            </Badge>
          ) : undefined
        }
      />
      <CardBody>
        {q.isLoading ? (
          <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>Reading AutoClaw check-in cards…</div>
        ) : !ci ? (
          <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
            {data?.error ?? "No check-in card data available from active AutoClaw accounts."}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div
              style={{
                borderRadius: "10px",
                border: "1px solid var(--border)",
                background: "var(--surface-2)",
                padding: "12px 14px",
                display: "flex",
                flexDirection: "column",
                gap: "10px",
              }}
            >
              {ci.vipText ? (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    color: "var(--purple)",
                  }}
                >
                  <Crown size={14} />
                  <span>
                    VIP · {ci.vipText.replace("Upgrade to ", "Upgrade to ")}
                  </span>
                </div>
              ) : null}

              <div style={{ display: "flex", alignItems: "baseline", gap: "8px" }}>
                <span
                  style={{
                    fontSize: "11.5px",
                    fontWeight: 600,
                    color: summary && summary.unclaimed === 0 ? "var(--green)" : "var(--text-secondary)",
                  }}
                >
                  {summary && summary.unclaimed === 0 ? "Claimed today" : "Unclaimed today"}
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "baseline", gap: "6px" }}>
                <span style={{ fontSize: "32px", fontWeight: 700, color: "var(--text-primary)", lineHeight: 1 }}>
                  {ci.dailyAmount}
                </span>
                <span style={{ fontSize: "12.5px", fontWeight: 600, color: "var(--text-secondary)" }}>credits</span>
              </div>

              <div style={{ fontSize: "12px", fontWeight: 600, color: "var(--text-primary)" }}>
                Streak {ci.currentStreakDays}/{ci.totalStreakWindow} days
                {ci.nextBonusDay !== null ? (
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
                    {" "}· +{ci.nextBonusAmount} bonus at {ci.nextBonusDay} days
                  </span>
                ) : null}
              </div>

              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", padding: "4px 2px" }}>
                {ci.days.map((d, i) => {
                  const checked = d.status === "checked" || i < ci.currentStreakDays;
                  const hasBonus = d.bonusAmount > 0;
                  return (
                    <div key={d.date || i} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "5px", flex: 1 }}>
                      <div
                        style={{
                          width: "26px",
                          height: "26px",
                          borderRadius: "50%",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          background: checked ? "color-mix(in srgb, var(--green) 15%, transparent)" : "transparent",
                          border: `1.5px solid ${checked ? "var(--green)" : hasBonus ? "var(--purple)" : "var(--border)"}`,
                          color: checked ? "var(--green)" : hasBonus ? "var(--purple)" : "var(--text-secondary)",
                          fontSize: "10px",
                          fontWeight: 700,
                        }}
                        title={`${d.date}: ${d.amount} credits${hasBonus ? ` + ${d.bonusAmount} bonus` : ""} (${d.status})`}
                      >
                        {checked ? <Check size={14} /> : hasBonus ? `+${d.bonusAmount}` : d.amount}
                      </div>
                      <span style={{ fontSize: "10px", color: "var(--text-secondary)" }}>
                        {hasBonus ? d.amount + "+" + d.bonusAmount : d.amount}
                      </span>
                    </div>
                  );
                })}
              </div>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "11.5px", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ color: "var(--text-primary)", fontWeight: 600 }}>
                  Today&apos;s check-in {ci.dailyAmount} credits{" "}
                  <span style={{ color: "var(--text-secondary)", fontWeight: 400 }}>{ci.validDaysText}</span>
                </span>
                <button
                  type="button"
                  onClick={() => void claimAllUnclaimed()}
                  disabled={claimBusy || !summary || summary.unclaimed === 0}
                  style={{
                    fontSize: "11.5px",
                    fontWeight: 600,
                    padding: "5px 14px",
                    borderRadius: "6px",
                    border: "1px solid var(--border)",
                    background: summary && summary.unclaimed > 0 ? "var(--accent)" : "var(--surface)",
                    color: summary && summary.unclaimed > 0 ? "#fff" : "var(--text-secondary)",
                    cursor: summary && summary.unclaimed > 0 && !claimBusy ? "pointer" : "default",
                  }}
                >
                  {claimBusy ? "Claiming…" : summary && summary.unclaimed > 0 ? `Claim (${summary.unclaimed})` : "Claimed"}
                </button>
              </div>
            </div>

            {promoModels.length > 0 ? (
              <div
                style={{
                  borderRadius: "8px",
                  border: "1px solid color-mix(in srgb, var(--accent) 30%, transparent)",
                  background: "color-mix(in srgb, var(--accent) 5%, transparent)",
                  padding: "10px 12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                }}
              >
                <span style={{ fontSize: "12px", fontWeight: 600, color: "var(--text-primary)" }}>Model promotions</span>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {promoModels.map((m) => (
                    <span
                      key={m.id}
                      style={{
                        fontSize: "11.5px",
                        fontWeight: 600,
                        padding: "3px 8px",
                        borderRadius: "6px",
                        background: "var(--surface)",
                        border: "1px solid var(--border)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {m.name}{" "}
                      <span style={{ color: "#3b82f6", fontWeight: 700 }}>{m.promoBadge}</span>{" "}
                      <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>({m.usageTier})</span>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}

            {data?.events.length ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {data.events.map((ev) => (
                  <EventRow key={ev.id} event={ev} />
                ))}
              </div>
            ) : null}
            {claimNotice ? <div style={{ fontSize: "11px", color: "var(--text-secondary)" }}>{claimNotice}</div> : null}
          </div>
        )}
      </CardBody>
    </Card>
  );
}
