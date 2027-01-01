/**
 * Live AutoClaw wallet check-in streak, VIP promo and model discount reader.
 *
 * Sources read from the official AutoClaw client surface:
 *   - `GET /asset-operation/api/v2/checkin/card` -> `daily` (amount, streak days,
 *     milestone bonuses), `vip_benefit` banner text, `identity` tier, `day_end_at`
 *   - `GET /autoclaw-proxy/proxy/autoclaw-model-config` -> `models[]` with
 *     `creditConsumptionLevel`, `creditCostFactor`, `metadata.pricingPromotion`
 *     (`50% Off` badges) and `metadata.contextLength.options`
 *
 * Read-only: never claims. Claiming goes through `POST /accounts/:id/checkin`.
 */
import { autoClawAppHeaders } from "../../providers/integrations/autoclaw/spec";
import { fetchAutoClawCheckinCard } from "../../providers/integrations/autoclaw/autoclaw-credits";
import type { EventTone } from "./buddy-events";

export interface AutoClawStreakDay {
  readonly date: string;
  readonly label: string;
  readonly amount: number;
  readonly bonusAmount: number;
  readonly status: string;
}

export interface AutoClawModelEventItem {
  readonly id: string;
  readonly title: string;
  readonly badgeLabel: string;
  readonly badgeTone: EventTone;
  readonly summary: string;
  readonly details: readonly string[];
  readonly endsAt: string | null;
  readonly claimable: boolean;
}

export interface AutoClawModelEntry {
  readonly id: string;
  readonly routerModelId: string;
  readonly name: string;
  readonly usageTier: string;
  readonly costFactor: number | null;
  readonly promoBadge: string | null;
  readonly contextWindow: number;
  readonly contextOptions: readonly number[];
}

export interface AutoClawEventsResponse {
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
  readonly events: readonly AutoClawModelEventItem[];
}

const MODEL_CONFIG_URL = "https://autoglm-api.autoglm.ai/autoclaw-proxy/proxy/autoclaw-model-config";

const rec = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const num = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : fallback;
const txt = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function isoFromEpochSeconds(sec: unknown): string | null {
  const n = num(sec, 0);
  return n > 0 ? new Date(n * 1000).toISOString() : null;
}

export function parseAutoClawCardCheckin(data: Record<string, unknown>): NonNullable<AutoClawEventsResponse["checkin"]> {
  const daily = rec(data["daily"]) ?? {};
  const streak = rec(daily["streak"]) ?? {};
  const rawDays = Array.isArray(streak["days"]) ? (streak["days"] as unknown[]) : [];
  const days: AutoClawStreakDay[] = rawDays.map((raw) => {
    const d = rec(raw) ?? {};
    const date = txt(d["biz_date"]) ?? "";
    const label = date.length >= 10 ? date.slice(8, 10).replace(/^0/, "") : "?";
    return {
      date,
      label,
      amount: num(d["amount"], 0),
      bonusAmount: num(d["bonus_amount"], 0),
      status: txt(d["status"]) ?? "upcoming",
    };
  });
  const currentStreak = num(streak["current_streak_days"], 0);
  const bonusDays = days
    .map((d, i) => ({ index: i + 1, bonus: d.bonusAmount }))
    .filter((d) => d.bonus > 0)
    .sort((a, b) => a.index - b.index);
  const upcomingBonus = bonusDays.find((d) => d.index > currentStreak) ?? bonusDays[0] ?? null;
  const amount = num(daily["amount"], days[0]?.amount ?? 300);
  const identity = rec(data["identity"]) ?? {};

  // Items carry a unix-second `expires_at` (~7 days out for granted credits).
  const items = Array.isArray(data["claimed_items"]) ? (data["claimed_items"] as unknown[]) : [];
  const firstExpires = items.map((it) => num(rec(it)?.["expires_at"], 0)).find((n) => n > 0) ?? 0;
  const validUntilIso = firstExpires ? isoFromEpochSeconds(firstExpires) : isoFromEpochSeconds(data["day_end_at"]);
  const diffDays = validUntilIso ? Math.max(1, Math.round((Date.parse(validUntilIso) - Date.now()) / 86_400_000)) : 7;

  return {
    dailyAmount: amount,
    currentStreakDays: currentStreak,
    totalStreakWindow: days.length > 0 ? days.length : 7,
    nextBonusDay: upcomingBonus ? upcomingBonus.index : null,
    nextBonusAmount: upcomingBonus ? upcomingBonus.bonus : 500,
    days,
    validUntilIso,
    validDaysText: `Valid ${diffDays}d`,
    vipText: txt(rec(data["vip_benefit"])?.["text"]),
    identityTier: txt(identity["payment"]),
  };
}

export function parseAutoClawModelConfig(payload: unknown): AutoClawModelEntry[] {
  const list = Array.isArray(rec(payload)?.["models"]) ? (rec(payload)!["models"] as unknown[]) : [];
  const out: AutoClawModelEntry[] = [];
  for (const raw of list) {
    const m = rec(raw);
    if (!m) continue;
    const id = txt(m["id"]);
    if (!id) continue;
    const name = txt(m["name"]) ?? id;
    const meta = rec(m["metadata"]);
    const promo = rec(meta?.["pricingPromotion"]);
    const promoBadge = promo && promo["enabled"] === true ? txt(promo["badge"]) : null;
    const ctxOpts = Array.isArray(rec(meta?.["contextLength"])?.["options"])
      ? ((rec(meta?.["contextLength"])!["options"] as unknown[]) ?? [])
          .map((o) => num(rec(o)?.["tokens"], 0))
          .filter((n) => n > 0)
      : [];
    out.push({
      id,
      routerModelId: id.replace(/^(?:zai|zaicoding)_/, ""),
      name,
      usageTier: txt(m["creditConsumptionLevel"]) ?? "Medium",
      costFactor: m["creditCostFactor"] !== undefined ? num(m["creditCostFactor"], null as unknown as number) : null,
      promoBadge,
      contextWindow: num(m["contextWindow"], 1_048_576),
      contextOptions: ctxOpts.length > 0 ? ctxOpts : [num(m["contextWindow"], 1_048_576)],
    });
  }
  return out;
}

const CACHE_TTL_MS = 90_000;
let cache: { at: number; value: AutoClawEventsResponse } | null = null;

export function _resetAutoClawEventsCacheForTests(): void {
  cache = null;
}

export async function fetchAutoClawEvents(
  accounts: ReadonlyArray<{ readonly id: string }>,
  resolveCredential: (providerId: string, accountId: string) => Promise<string>,
  now: Date = new Date(),
  skipCache = false,
): Promise<AutoClawEventsResponse> {
  if (!skipCache && cache && now.getTime() - cache.at < CACHE_TTL_MS) return cache.value;

  let representative: AutoClawEventsResponse["checkin"] = null;
  let claimed = 0;
  let unclaimed = 0;
  let failed = 0;
  const unclaimedIds: string[] = [];
  let bestToken: string | null = null;
  let authError: string | null = null;

  // Read up to 8 cards in parallel so the card renders fast even with many accounts.
  const results = await Promise.all(
    accounts.map(async (acc) => {
      try {
        const cred = await resolveCredential("autoclaw", acc.id);
        const card = await fetchAutoClawCheckinCard(cred);
        if (!card.ok) return { kind: "failed" as const, error: card.error, id: acc.id };
        const parsed = parseAutoClawCardCheckin(card.data);
        const isClaimed = card.data["claim_status"] === "claimed";
        return { kind: isClaimed ? ("claimed" as const) : ("unclaimed" as const), parsed, cred, id: acc.id };
      } catch (err) {
        return { kind: "failed" as const, error: err instanceof Error ? err.message : "credential error", id: acc.id };
      }
    }),
  );

  for (const r of results) {
    if (r.kind === "failed") {
      failed += 1;
      authError ??= r.error;
    } else if (r.kind === "claimed") {
      claimed += 1;
      representative ??= r.parsed;
      bestToken ??= r.cred;
    } else {
      unclaimed += 1;
      unclaimedIds.push(r.id);
      if (!representative) {
        representative = r.parsed;
        bestToken = r.cred;
      }
    }
  }
  if (claimed > 0) {
    // Prefer a claimed card for streak display so the streak count reflects today.
    const c = results.find((r) => r.kind === "claimed");
    if (c && c.kind === "claimed") {
      representative = c.parsed;
      bestToken ??= c.cred;
    }
  }

  const models: AutoClawModelEntry[] = [];
  if (bestToken) {
    try {
      const res = await fetch(`${MODEL_CONFIG_URL}`, {
        headers: { ...autoClawAppHeaders(), authorization: `Bearer ${bestToken}` },
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) models.push(...parseAutoClawModelConfig(await res.json()));
    } catch {
      // Model config is additive — check-in events still render without it.
    }
  }

  const events: AutoClawModelEventItem[] = [];
  if (representative) {
    const nextInfo =
      representative.nextBonusDay !== null
        ? `+${representative.nextBonusAmount} bonus at ${representative.nextBonusDay} days`
        : "all streak milestones reached";
    events.push({
      id: "autoclaw-daily-checkin",
      title: "Daily check-in credits",
      badgeLabel: unclaimed === 0 && failed === 0 ? "Claimed today" : "Claimable",
      badgeTone: unclaimed === 0 && failed === 0 ? "ok" : "purple",
      summary: `${representative.dailyAmount} credits · Streak ${representative.currentStreakDays}/${representative.totalStreakWindow} days (${nextInfo})`,
      details: [
        `Today grants ${representative.dailyAmount} credits, ${representative.validDaysText}.`,
        ...representative.days.map(
          (d, i) => `Day ${i + 1} (${d.date}): ${d.amount} credits${d.bonusAmount > 0 ? ` + ${d.bonusAmount} bonus` : ""} — ${d.status}`,
        ),
        `${claimed} of ${accounts.length} account(s) claimed today${unclaimed > 0 ? `, ${unclaimed} still unclaimed` : ""}${failed > 0 ? `, ${failed} read error` : ""}.`,
      ],
      endsAt: representative.validUntilIso,
      claimable: unclaimed > 0,
    });

    if (representative.vipText) {
      events.push({
        id: "autoclaw-vip-banner",
        title: "VIP daily check-in upgrade",
        badgeLabel: "VIP",
        badgeTone: "purple",
        summary: representative.vipText,
        details: [
          representative.vipText,
          `Current tier: ${representative.identityTier ?? "free"}. Base daily reward is ${representative.dailyAmount} points.`,
        ],
        endsAt: null,
        claimable: false,
      });
    }
  }

  const promos = new Map<string, AutoClawModelEntry[]>();
  for (const m of models) {
    if (!m.promoBadge) continue;
    const arr = promos.get(m.promoBadge) ?? [];
    arr.push(m);
    promos.set(m.promoBadge, arr);
  }
  for (const [badge, entries] of promos) {
    events.push({
      id: `autoclaw-promo-${badge.toLowerCase().replace(/\s+/g, "-")}`,
      title: `Model promotion: ${badge}`,
      badgeLabel: badge,
      badgeTone: "info",
      summary: entries.map((m) => m.name).join(", "),
      details: entries.map((m) => {
        const factor = m.costFactor !== null ? ` (base ${m.costFactor}x, discounted ~${(m.costFactor * 0.5).toFixed(2)}x)` : "";
        return `${m.name}: ${badge}${factor}, usage tier ${m.usageTier}`;
      }),
      endsAt: null,
      claimable: false,
    });
  }

  const value: AutoClawEventsResponse = {
    ok: true,
    fetchedAt: now.toISOString(),
    error: claimed + unclaimed === 0 ? authError : null,
    checkin: representative,
    accountSummary: { total: accounts.length, claimed, unclaimed, failed, unclaimedAccountIds: unclaimedIds },
    models,
    events,
  };
  cache = { at: now.getTime(), value };
  return value;
}
