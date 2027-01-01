import type { ProviderQuotaWindow } from "../../providers/quota/quota-contracts";

export interface BuddyCreditPack {
  readonly label: string;
  readonly remaining: number;
  readonly limit: number;
  readonly expiresAt: string | null;
  readonly recurring: boolean;
}

export interface BuddyBalanceSummary {
  readonly plan: string | null;
  readonly totalRemaining: number;
  readonly totalLimit: number;
  readonly packs: readonly BuddyCreditPack[];
  readonly nearestExpiry: string | null;
}

/**
 * Folds the Tencent billing windows into a spendable-credit figure.
 *
 * Each window carries `used` and `limit` of a package, so remaining credits are
 * `limit - used` (never derived from rounded percentages). Windows whose used
 * value is missing are skipped rather than guessed at full size.
 */
export function summarizeBuddyQuota(windows: readonly ProviderQuotaWindow[]): BuddyBalanceSummary {
  const packs: BuddyCreditPack[] = [];
  let totalRemaining = 0;
  let totalLimit = 0;
  for (const w of windows) {
    if (w.limit === null || w.limit === undefined || w.used === null || w.used === undefined) continue;
    const remaining = Math.max(0, Math.round((w.limit - w.used) * 100) / 100);
    packs.push({
      label: w.label,
      remaining,
      limit: w.limit,
      expiresAt: w.resetsAt,
      recurring: w.recurring !== false,
    });
    totalRemaining += remaining;
    totalLimit += w.limit;
  }
  const expiries = packs
    .filter((p) => !p.recurring && p.remaining > 0 && p.expiresAt !== null)
    .map((p) => p.expiresAt as string)
    .sort();
  return {
    plan: null,
    totalRemaining: Math.round(totalRemaining * 100) / 100,
    totalLimit: Math.round(totalLimit * 100) / 100,
    packs,
    nearestExpiry: expiries[0] ?? null,
  };
}
