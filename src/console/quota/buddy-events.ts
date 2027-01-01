/**
 * Live WorkBuddy events & model promotions reader (read-only).
 *
 * Sources probed on workbuddy.ai (2027-01-01):
 *   - `/v3/config`                              -> `data.modelPromotions` (live Free-now windows) and `data.models` (`x0.00` credits)
 *   - `/v2/billing/meter/checkin-activity-status` -> daily credit, period window, cumulative milestones
 *   - `/v2/activity/growth/streak`              -> streak tiers (7d / 14d / 28d) and next tier countdown
 *   - `/activity/workbuddy/invitation/v2/my-progress` -> invite credits and free-model-day rewards
 *
 * Never claims or reports anything. Results are cached briefly so a page that
 * mounts several hooks only makes one upstream round per cache window.
 */
import type { ProviderPromotion } from "../../providers/provider-metadata";
import { providerBaseUrl } from "../../providers/provider-metadata";

export type EventTone = "ok" | "info" | "warn" | "purple";

export interface WorkBuddyEventItem {
  readonly id: string;
  readonly title: string;
  readonly badgeLabel: string;
  readonly badgeTone: EventTone;
  readonly summary: string;
  readonly details: readonly string[];
  readonly endsAt: string | null;
  readonly claimable: boolean;
}

export interface WorkBuddyEventsResponse {
  readonly ok: boolean;
  readonly fetchedAt: string;
  readonly modelPromotions: readonly ProviderPromotion[];
  readonly freeModelIds: readonly string[];
  readonly creditRates: Readonly<Record<string, string>>;
  readonly events: readonly WorkBuddyEventItem[];
}

type Rec = Record<string, unknown>;

const rec = (v: unknown): Rec | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** Inclusive last calendar day (YYYY-MM-DD) of a promotion. */
export function promotionEndDate(p: Rec): string | null {
  const matchers = Array.isArray(p.matchers) ? (p.matchers as Rec[]) : [];
  for (const m of matchers) {
    const range = rec(m?.date_range);
    const end = range && str(range.end);
    if (end) return end.slice(0, 10);
  }
  const schedule = rec(p.schedule);
  const until = schedule && str(schedule.validUntil);
  if (until) {
    const t = Date.parse(until);
    if (Number.isFinite(t)) return new Date(t - 60_000).toISOString().slice(0, 10);
  }
  return null;
}

export function promotionIsActiveNow(p: Rec, now: Date = new Date()): boolean {
  if (p.enabled !== true) return false;
  const schedule = rec(p.schedule);
  const fromRaw = schedule ? str(schedule.validFrom) : null;
  const from = fromRaw ? Date.parse(fromRaw) : NaN;
  const untilRaw = schedule ? str(schedule.validUntil) : null;
  const until = untilRaw ? Date.parse(untilRaw) : NaN;
  const t = now.getTime();
  if (Number.isFinite(from) && t < from) return false;
  if (Number.isFinite(until) && t >= until) return false;
  const matchers = Array.isArray(p.matchers) ? (p.matchers as Rec[]) : [];
  const dateMatchers = matchers.map((m) => rec(m?.date_range)).filter((r): r is Rec => r !== null);
  if (dateMatchers.length > 0) {
    const today = now.toISOString().slice(0, 10);
    const inWindow = dateMatchers.some((r) => {
      const s = str(r.start)?.slice(0, 10);
      const e = str(r.end)?.slice(0, 10);
      return (!s || today >= s) && (!e || today <= e);
    });
    if (!inWindow) return false;
  }
  return true;
}

/** Model ids in LianRouter's catalog that a vendor promo's modelIds map onto. */
export function catalogModelIdsForPromo(modelIds: readonly string[]): string[] {
  const out = new Set(modelIds);
  if (modelIds.includes("hy4flash-free") || modelIds.includes("hy4.1-flash") || modelIds.includes("hy4flash")) {
    out.add("hy4-flash");
  }
  return [...out];
}

/** Parses vendor `modelPromotions` into LianRouter's `ProviderPromotion[]` badge shape. */
export function parseModelPromotions(configData: unknown, now: Date = new Date()): ProviderPromotion[] {
  const root = rec(configData);
  const list = root && Array.isArray(root.modelPromotions) ? (root.modelPromotions as unknown[]) : [];
  const byKey = new Map<string, ProviderPromotion>();
  for (const raw of list) {
    const p = rec(raw);
    if (!p || !promotionIsActiveNow(p, now)) continue;
    const ids = Array.isArray(p.modelIds) ? p.modelIds.map((x) => String(x)) : [];
    if (ids.length === 0) continue;
    const label = (rec(p.badge) && str(rec(p.badge)!.labelEn)) || str(p.kind) || "Promo";
    const end = promotionEndDate(p);
    if (!end) continue;
    const mapped = catalogModelIdsForPromo(ids);
    const key = `${label}|${end}|${[...mapped].sort().join(",")}`;
    byKey.set(key, { label, modelIds: mapped, startsAt: now.toISOString().slice(0, 10), endsAt: end });
  }
  return [...byKey.values()];
}

/** Parses one check-in activity payload into an event entry. */
export function buildDailyCreditEvent(statusData: unknown): WorkBuddyEventItem | null {
  const d = rec(statusData);
  if (!d || d.active !== true) return null;
  const daily = num(d.daily_credit) ?? num(d.today_credit) ?? 0;
  const milestones = Array.isArray(d.milestones) ? (d.milestones as unknown[]) : [];
  const details: string[] = [];
  const milestoneText: string[] = [];
  for (const raw of milestones) {
    const m = rec(raw);
    if (!m) continue;
    const days = num(m.days);
    const credit = num(m.credit) ?? 0;
    details.push(`Day ${days} cumulative: +${credit} credits`);
    if (days !== null) milestoneText.push(`+${credit} @ ${days}d`);
  }
  const endTime = str(d.end_time);
  const startTime = str(d.start_time);
  return {
    id: "daily-checkin-credits",
    title: "Free Daily Credits (Check-in)",
    badgeLabel: `${daily} credits/day`,
    badgeTone: "ok",
    summary: `${daily}/day${milestoneText.length > 0 ? ` · milestones ${milestoneText.join(", ")}` : ""}`,
    details: [
      `Daily grant: ${daily} credits per account on manual/auto check-in`,
      ...details,
      ...(startTime && endTime ? [`Period: ${startTime} – ${endTime} (Asia/Shanghai)`] : []),
    ],
    endsAt: endTime ? endTime.slice(0, 10) : null,
    claimable: false,
  };
}

/** Parses `/activity/growth/streak` data into a streak-reward event entry. */
export function buildStreakEvent(streakData: unknown): WorkBuddyEventItem | null {
  const d = rec(streakData);
  if (!d) return null;
  const streak = rec(d.streak);
  const redemption = rec(d.redemption_status);
  const days = (streak && num(streak.days)) ?? 0;
  const nextTier = (streak && str(streak.next_tier)) || null;
  const remaining = (streak && num(streak.next_tier_remaining)) ?? null;
  const tiers = redemption && Array.isArray(redemption.tiers) ? (redemption.tiers as unknown[]) : [];
  const details: string[] = [];
  const summaryParts: string[] = [];
  for (const raw of tiers) {
    const t = rec(raw);
    if (!t) continue;
    const label = str(t.tier) ?? `${t.days}d`;
    const credit = num(t.credit) ?? 0;
    const energy = num(t.energy) ?? 0;
    const status = redemption ? str(redemption[`tier_${label}_status`]) : null;
    const parts = [credit > 0 ? `+${credit}cr` : null, energy > 0 ? `+${energy}e` : null].filter(Boolean).join(" ");
    summaryParts.push(`${label}(${parts || "reward"})`);
    details.push(`Streak tier ${label}: ${parts || "reward"} — ${status ?? "locked"}`);
  }
  if (summaryParts.length === 0) return null;
  return {
    id: "streak-tier-rewards",
    title: "Monthly Streak Rewards",
    badgeLabel: `${days}d streak`,
    badgeTone: "info",
    summary: summaryParts.join(" · "),
    details: [
      `Current streak: ${days} days${nextTier ? ` · next tier ${nextTier} in ${remaining ?? "?"} day(s)` : ""}`,
      ...details,
    ],
    endsAt: null,
    claimable: details.some((x) => /available|claimable|unlocked/i.test(x)),
  };
}

/** Parses invitation progress into a referral event entry. */
export function buildInviteEvent(inviteData: unknown): WorkBuddyEventItem | null {
  const d = rec(inviteData);
  if (!d) return null;
  const welcome = num(d.welcome_credits) ?? 0;
  const inviter = num(d.inviter_reward_credits) ?? 0;
  const count = num(d.invite_count) ?? 0;
  const maxCount = num(d.max_invite_count) ?? num(d.cap_value) ?? 0;
  const level = rec(d.level_progress);
  const modelRewards = level ? rec(level.model_rewards) : null;
  const freeDays = modelRewards ? num(modelRewards.free_days) : null;
  const details = [
    `Welcome bonus: ${welcome} credits`,
    `Inviter reward: +${inviter} credits per invited friend`,
    `Invited so far: ${count}/${maxCount || "∞"}`,
  ];
  if (freeDays) details.push(`Milestone bonus: up to ${freeDays} free model day(s) at ${JSON.stringify(modelRewards?.nodes ?? [])}`);
  return {
    id: "invite-rewards",
    title: "Invite Friends Rewards",
    badgeLabel: `${welcome}cr welcome`,
    badgeTone: "purple",
    summary: `+${inviter}cr / invite${freeDays ? ` · up to ${freeDays} free model days` : ""}`,
    details,
    endsAt: null,
    claimable: false,
  };
}

/** Base URL that serves WorkBuddy's billing & activity routes (with `/v2` prefix). */
function workbuddyRoot(): string {
  const base = providerBaseUrl("workbuddy").replace(/\/+$/, "");
  return base.endsWith("/v2") ? base.slice(0, -3) : base;
}

export function buildWorkBuddyHeaders(credential: string): Record<string, string> {
  return {
    Authorization: `Bearer ${credential}`,
    "User-Agent": "WorkBuddy/5.13.4",
    "X-Product": "SaaS",
    "X-Product-Code": "workbuddy",
    "X-Domain": new URL(workbuddyRoot()).hostname,
    "X-IDE-Type": "IDE",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": "5.13.4",
    "X-Requested-With": "XMLHttpRequest",
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

async function getJson(url: string, headers: Record<string, string>, fetcher: typeof fetch, method = "GET"): Promise<unknown> {
  try {
    const res = await fetcher(url, {
      method,
      headers,
      ...(method === "POST" ? { body: "{}" } : {}),
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) return null;
    const json = rec(await res.json().catch(() => null));
    if (json && json.code !== undefined && Number(json.code) !== 0) return null;
    return json ? (json.data ?? json) : null;
  } catch {
    return null;
  }
}

const CACHE_TTL_MS = 90_000;
let cache: { at: number; value: WorkBuddyEventsResponse } | null = null;

export function _resetWorkBuddyEventsCacheForTests(): void {
  cache = null;
}

/** Fetches all WorkBuddy events (cached 90s, read-only). */
export async function fetchWorkBuddyEvents(
  credential: string,
  fetcher: typeof fetch = fetch,
  now: Date = new Date(),
  skipCache = false,
): Promise<WorkBuddyEventsResponse> {
  if (!skipCache && cache && now.getTime() - cache.at < CACHE_TTL_MS) return cache.value;
  const root = workbuddyRoot();
  const headers = buildWorkBuddyHeaders(credential);

  const [config, checkin, streak, invite] = await Promise.all([
    getJson(`${root}/v3/config`, headers, fetcher),
    getJson(`${root}/v2/billing/meter/checkin-activity-status`, headers, fetcher, "POST"),
    getJson(`${root}/v2/activity/growth/streak`, headers, fetcher),
    getJson(`${root}/activity/workbuddy/invitation/v2/my-progress`, headers, fetcher),
  ]);

  const modelPromotions = parseModelPromotions(config, now);
  const configModels = rec(config) && Array.isArray(rec(config)!.models) ? (rec(config)!.models as unknown[]) : [];
  const promoFreeIds = new Set(modelPromotions.flatMap((p) => p.modelIds));
  const freeModelIds: string[] = [];
  for (const raw of configModels) {
    const m = rec(raw);
    const id = m && str(m.id);
    if (!id || promoFreeIds.has(id)) continue;
    if (String(m!.credits ?? "").includes("0.00")) freeModelIds.push(id);
  }

  const events: WorkBuddyEventItem[] = [];
  const dailyEv = buildDailyCreditEvent(checkin);
  if (dailyEv) events.push(dailyEv);

  const rawPromos = (Array.isArray(rec(config)?.modelPromotions) ? (rec(config)!.modelPromotions as Rec[]) : []);
  for (const promo of modelPromotions) {
    const matchedRaw = rawPromos.find(
      (p) => Array.isArray(p?.modelIds) && promo.modelIds.some((id) => (p!.modelIds as unknown[]).includes(id)),
    );
    const text = matchedRaw && rec(matchedRaw.hover) ? str(rec(matchedRaw.hover)!.textEn) : null;
    const primaryModel = promo.modelIds[0] ?? promo.label;
    events.push({
      id: `promo-${promo.modelIds.join("-")}`,
      title: `Free ${primaryModel}`,
      badgeLabel: promo.label,
      badgeTone: "ok",
      summary: `Free until ${promo.endsAt}${promo.modelIds.length > 1 ? ` (+${promo.modelIds.length - 1} variant)` : ""}`,
      details: [
        `Applies to models: ${promo.modelIds.join(", ")}`,
        text ?? `Vendor promotion active for ${promo.modelIds.join(", ")}`,
        `Window ends ${promo.endsAt} (Asia/Shanghai) — badge on the model card above follows this date`,
      ],
      endsAt: promo.endsAt,
      claimable: false,
    });
  }

  if (freeModelIds.length > 0) {
    events.push({
      id: "always-free-models",
      title: "Free-rate models (x0.00 credits)",
      badgeLabel: "0 credits",
      badgeTone: "ok",
      summary: freeModelIds.join(", "),
      details: [`Charged at x0.00 credits with no promo window: ${freeModelIds.join(", ")}`],
      endsAt: null,
      claimable: false,
    });
  }

  const streakEv = buildStreakEvent(streak);
  if (streakEv) events.push(streakEv);
  const inviteEv = buildInviteEvent(invite);
  if (inviteEv) events.push(inviteEv);

  const creditRates: Record<string, string> = {};
  for (const raw of configModels) {
    const m = rec(raw);
    const id = m && str(m.id);
    if (id && m && typeof m.credits === "string" && m.credits.trim()) creditRates[id] = m.credits.trim();
  }
  // Alias hy4-flash rate to its live variant so the model chip matches the active rate.
  if (creditRates["hy4flash-free"] && !creditRates["hy4-flash"]) creditRates["hy4-flash"] = creditRates["hy4flash-free"];
  const value: WorkBuddyEventsResponse = {
    ok: true,
    fetchedAt: now.toISOString(),
    modelPromotions,
    freeModelIds,
    creditRates,
    events,
  };
  cache = { at: now.getTime(), value };
  return value;
}
