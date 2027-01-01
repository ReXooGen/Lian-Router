import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Gift, Sparkles } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Badge } from "../../components/ui/badge";
import { Card, CardBody, CardHeader } from "../../components/ui/card";
import { Inline } from "../../components/ui/inline";
import { consoleRequest } from "../../lib/api";
import { querySignal } from "../../lib/hooks/common";

export interface WorkBuddyEventItem {
  readonly id: string;
  readonly title: string;
  readonly badgeLabel: string;
  readonly badgeTone: "ok" | "info" | "warn" | "purple";
  readonly summary: string;
  readonly details: readonly string[];
  readonly endsAt: string | null;
  readonly claimable: boolean;
}

export interface WorkBuddyEventsResponse {
  readonly ok: boolean;
  readonly fetchedAt: string;
  readonly modelPromotions: ReadonlyArray<{
    readonly label: string;
    readonly modelIds: readonly string[];
    readonly startsAt: string;
    readonly endsAt: string;
  }>;
  readonly freeModelIds: readonly string[];
  readonly creditRates: Readonly<Record<string, string>>;
  readonly events: readonly WorkBuddyEventItem[];
}

export function supportsBuddyEvents(providerId: string): boolean {
  return providerId.trim().toLowerCase() === "workbuddy";
}

export function useWorkBuddyEvents(providerId: string) {
  return useQuery({
    queryKey: ["console", "quota", "workbuddy-events"] as const,
    queryFn: (context) =>
      consoleRequest<WorkBuddyEventsResponse>("/quota/workbuddy-events", {
        signal: querySignal(context),
      }),
    enabled: supportsBuddyEvents(providerId),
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
        aria-expanded={open}
        style={{
          width: "100%",
          background: "none",
          border: 0,
          padding: "10px 12px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <Inline gap="8px">
          {open ? <ChevronDown size={14} color="var(--text-tertiary)" /> : <ChevronRight size={14} color="var(--text-tertiary)" />}
          <span style={{ fontSize: "13px", fontWeight: 600, color: "var(--text-primary)" }}>{event.title}</span>
          <Badge tone={event.badgeTone}>{event.badgeLabel}</Badge>
        </Inline>
        <span
          style={{
            fontSize: "12px",
            color: "var(--text-secondary)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            maxWidth: "48%",
          }}
        >
          {event.endsAt ? `until ${event.endsAt}` : event.summary}
        </span>
      </button>
      {open ? (
        <ul
          style={{
            margin: 0,
            padding: "0 14px 10px 32px",
            fontSize: "12px",
            color: "var(--text-secondary)",
            display: "grid",
            gap: "4px",
          }}
        >
          {event.details.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Banner strip of live WorkBuddy events, model promos and reward programs. */
export function BuddyEventsCard({ providerId }: { readonly providerId: string }): ReactNode {
  const eventsQuery = useWorkBuddyEvents(providerId);
  if (!supportsBuddyEvents(providerId)) return null;

  const events = eventsQuery.data?.events ?? [];
  const total = events.length;
  const freePromos = events.filter((e) => e.badgeTone === "ok").length;

  return (
    <Card>
      <CardHeader
        title="Events & rewards"
        subtitle="Live promotions, free model allowances and reward programs on WorkBuddy"
        icon={<Sparkles size={16} />}
        action={
          total > 0 ? (
            <Badge tone="info">
              {total} active {total === 1 ? "event" : "events"}
            </Badge>
          ) : null
        }
      />
      <CardBody>
        {eventsQuery.isPending && total === 0 ? (
          <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-secondary)" }}>Reading live WorkBuddy events…</p>
        ) : events.length === 0 ? (
          <Inline gap="8px">
            <Gift size={14} color="var(--text-tertiary)" />
            <span style={{ fontSize: "12.5px", color: "var(--text-secondary)" }}>
              No events could be read from the vendor right now. Use Refresh on the credits card below to retry.
            </span>
          </Inline>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div
              style={{
                padding: "10px 12px",
                borderRadius: "8px",
                border: "1px solid color-mix(in srgb, var(--green) 35%, transparent)",
                background: "color-mix(in srgb, var(--green) 6%, transparent)",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <span style={{ fontSize: "12.5px", fontWeight: 600, color: "var(--text-primary)" }}>
                  Free models on WorkBuddy
                </span>
                <Badge tone="ok">{(eventsQuery.data?.modelPromotions ?? []).reduce((acc, p) => acc + p.modelIds.length, 0)} promo · {(eventsQuery.data?.freeModelIds ?? []).length} always free</Badge>
              </div>
              {(eventsQuery.data?.modelPromotions ?? []).length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  <span style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-secondary)" }}>
                    Free now — promo window (ends {new Date(eventsQuery.data!.modelPromotions[0]!.endsAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Shanghai" })})
                  </span>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                    {Array.from(new Set((eventsQuery.data?.modelPromotions ?? []).flatMap((p) => p.modelIds))).map((mid) => (
                      <span
                        key={`promo-${mid}`}
                        style={{
                          fontSize: "11.5px",
                          fontWeight: 600,
                          padding: "3px 8px",
                          borderRadius: "999px",
                          color: "var(--green)",
                          border: "1px solid color-mix(in srgb, var(--green) 35%, transparent)",
                          background: "var(--surface)",
                        }}
                      >
                        {mid}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {(eventsQuery.data?.freeModelIds ?? []).length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  <span style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-secondary)" }}>
                    Always free — x0.00 credit rate
                  </span>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                    {(eventsQuery.data?.freeModelIds ?? []).map((mid) => (
                      <span
                        key={`always-${mid}`}
                        style={{
                          fontSize: "11.5px",
                          fontWeight: 600,
                          padding: "3px 8px",
                          borderRadius: "999px",
                          color: "var(--teal)",
                          border: "1px solid color-mix(in srgb, var(--teal) 35%, transparent)",
                        }}
                      >
                        {mid}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
            {events.filter((event) => event.badgeTone !== "ok").map((event) => (
              <EventRow key={event.id} event={event} />
            ))}
            <span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>
              Click a row to expand its reward rules. {freePromos > 0 ? "Model badges in the Models section below follow these windows." : ""}
            </span>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
