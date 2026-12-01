/**
 * Automatic xingchi daily check-in.
 *
 * The vendor grants a free credit package once per vendor day. When a tenant
 * opts in, this task claims it only for that tenant's DB-linked vendor emails.
 * Unbound host sessions and other tenants' accounts are never automatic targets.
 *
 * Scheduling is snapshot-driven, not clock-blind: the balance snapshot already
 * carries each account's `nextClaimAt`, so a tick with nothing due is a file
 * read and no upstream work. Only when at least one account is due does the
 * task refresh sessions (refresh tokens are single-use, so an unnecessary
 * rotation is not free) and post the claim. An account whose state is unknown
 * — no snapshot row yet, or a failed refresh — gets at most one attempt per
 * vendor day, so a dead token retries tomorrow instead of every tick.
 *
 * Vendor day is UTC+8: the snapshot's `nextClaimAt` values land on midnight
 * +08:00, and keying the retry marker on UTC would hold an account for eight
 * hours after its grant went live again.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { LianRouterDatabase } from "../persistence/postgres";
import { consoleSettings, providerAccounts } from "../persistence/schema";
import { bumpSettingsRevision } from "../persistence/tenant-preferences";
import { log } from "../observability/logger";
import {
  claimCheckin,
  refreshAccount,
} from "../providers/integrations/xingchi/xingchi-session";
import {
  readXingchiBalanceSnapshot,
  type XingchiBalanceSnapshotAccount,
} from "../providers/integrations/xingchi/xingchi-balance-snapshot";
import type { ScheduledTaskRegistry } from "./tasks";

export interface XingchiAutoClaimState {
  readonly enabled: boolean;
  readonly lastRunAt: string | null;
  readonly nextRunAt: string | null;
}

/** Vendor-local day boundary, measured in UTC+8 (see the module comment). */
const VENDOR_DAY_OFFSET_MS = 8 * 60 * 60 * 1000;
/** A 5-minute tick keeps a due claim close to `nextClaimAt` without polling hard. */
const TICK_INTERVAL_MS = 5 * 60 * 1000;
/** Long enough that boot's own migrations and seeding settle first. */
const STARTUP_DELAY_MS = 20 * 1000;

const lastRunByTenant = new Map<string, string>();
let inFlight: Promise<void> | null = null;
/** Normalized verified email → vendor day already attempted. */
const attemptedOnDay = new Map<string, string>();

function vendorDayKey(timestampMs: number): string {
  return new Date(timestampMs + VENDOR_DAY_OFFSET_MS).toISOString().slice(0, 10);
}

/** The next vendor midnight as an ISO instant, for the state endpoint. */
function nextVendorMidnight(timestampMs: number): string {
  const shifted = timestampMs + VENDOR_DAY_OFFSET_MS;
  const next = Math.floor(shifted / 86_400_000) * 86_400_000 + 86_400_000;
  return new Date(next - VENDOR_DAY_OFFSET_MS).toISOString();
}

/** Reads only the caller tenant's opt-in; another tenant cannot enable it. */
export async function readXingchiAutoClaim(db: LianRouterDatabase, tenantId: string): Promise<boolean> {
  const rows = await db
    .select({ preferences: consoleSettings.preferences })
    .from(consoleSettings)
    .where(eq(consoleSettings.tenantId, tenantId));
  return rows.some((row) => row.preferences?.xingchiAutoClaim === true);
}

/** Persists the toggle into one tenant's preferences bag. */
export async function setXingchiAutoClaim(
  db: LianRouterDatabase,
  tenantId: string,
  enabled: boolean,
): Promise<void> {
  const now = new Date();
  const patch = JSON.stringify({ xingchiAutoClaim: enabled });
  await db
    .insert(consoleSettings)
    .values({ tenantId, preferences: { xingchiAutoClaim: enabled }, updatedAt: now })
    .onConflictDoUpdate({
      target: consoleSettings.tenantId,
      // Merge so runtime settings owned by other writers survive the toggle.
      set: {
        preferences: sql`${consoleSettings.preferences} || ${patch}::jsonb`,
        updatedAt: now,
      },
    });
  bumpSettingsRevision();
}

/** The earliest future `nextClaimAt` across accounts, or null when none is scheduled. */
function nextScheduledClaim(
  accounts: readonly XingchiBalanceSnapshotAccount[],
  nowMs: number,
): string | null {
  let earliest = Number.POSITIVE_INFINITY;
  for (const account of accounts) {
    if (account.checkin === null || !account.checkin.enabled) continue;
    const raw = account.checkin.nextClaimAt;
    if (raw === null) continue;
    const at = Date.parse(raw);
    if (Number.isFinite(at) && at > nowMs && at < earliest) earliest = at;
  }
  return Number.isFinite(earliest) ? new Date(earliest).toISOString() : null;
}

/** True when this account's grant is claimable now by the snapshot's own clock. */
function isDue(
  account: XingchiBalanceSnapshotAccount,
  nowMs: number,
  day: string,
): boolean {
  if (account.checkin !== null && !account.checkin.enabled) return false;
  const raw = account.checkin?.nextClaimAt ?? null;
  const at = raw === null ? Number.NaN : Date.parse(raw);
  if (Number.isFinite(at)) return at <= nowMs;
  // No schedule to trust: fall back to one attempt per vendor day so a broken
  // account cannot consume a refresh on every tick.
  return attemptedOnDay.get(account.email.trim().toLowerCase()) !== day;
}

/** Refreshes and claims due DB-linked accounts of opted-in tenants only. */
async function attemptAutoClaim(db: LianRouterDatabase): Promise<void> {
  const settings = await db
    .select({ tenantId: consoleSettings.tenantId, preferences: consoleSettings.preferences })
    .from(consoleSettings);
  const enabledTenants = settings
    .filter((row) => row.preferences?.xingchiAutoClaim === true)
    .map((row) => row.tenantId);
  if (enabledTenants.length === 0) return;
  const linked = await db
    .select({ tenantId: providerAccounts.tenantId, email: providerAccounts.accountEmail })
    .from(providerAccounts)
    .where(and(
      eq(providerAccounts.providerId, "xingchi"),
      inArray(providerAccounts.tenantId, enabledTenants),
    ));
  const ownersByEmail = new Map<string, Set<string>>();
  for (const account of linked) {
    const email = account.email?.trim().toLowerCase() ?? "";
    if (email.length === 0 || account.tenantId === null) continue;
    let owners = ownersByEmail.get(email);
    if (owners === undefined) {
      owners = new Set();
      ownersByEmail.set(email, owners);
    }
    owners.add(account.tenantId);
  }
  if (ownersByEmail.size === 0) return;
  const nowMs = Date.now();
  const day = vendorDayKey(nowMs);
  const snapshot = await readXingchiBalanceSnapshot();
  const snapshots = new Map((snapshot?.accounts ?? []).map((account) => [account.email.trim().toLowerCase(), account]));
  const targets = [...ownersByEmail.keys()].filter((email) =>
    isDue(snapshots.get(email) ?? { email, checkin: null, error: null }, nowMs, day),
  );
  if (targets.length === 0) return;
  log.info(`[xingchi-auto-claim] sweep start: ${targets.length} account(s) due`);
  for (const email of targets) {
    try {
      const outcome = await refreshAccount(email);
      if (outcome === null || outcome.access === null) {
        log.error(`[xingchi-auto-claim] ${email} refresh failed: ${outcome?.error ?? "no access token"}`);
      } else {
        const result = await claimCheckin(email, outcome.access);
        const amount = result.amount === null ? "" : ` (${result.amount})`;
        if (result.state === "claimed" || result.state === "already") {
          log.info(`[xingchi-auto-claim] ${email} ${result.state}${amount}`);
        } else {
          log.error(`[xingchi-auto-claim] ${email} ${result.state}: ${result.message}`);
        }
      }
    } catch (error) {
      log.error(`[xingchi-auto-claim] ${email} claim threw`, error as Error);
    }
    attemptedOnDay.set(email, day);
    for (const tenantId of ownersByEmail.get(email) ?? []) {
      lastRunByTenant.set(tenantId, new Date().toISOString());
    }
  }
}

/**
 * One pass, coalesced: a manual toggle and a ticking scheduler share the same
 * in-flight promise instead of racing two session refreshes over one token.
 */
export function runXingchiAutoClaim(db: LianRouterDatabase): Promise<void> {
  if (inFlight !== null) return inFlight;
  inFlight = (async () => {
    try {
      await attemptAutoClaim(db);
    } catch (error) {
      // A scheduling failure must not kill the timer; the next tick retries.
      log.error("[xingchi-auto-claim] sweep failed", error as Error);
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Current state for the console endpoint. */
export async function describeXingchiAutoClaim(
  db: LianRouterDatabase,
  tenantId: string,
): Promise<XingchiAutoClaimState> {
  const enabled = await readXingchiAutoClaim(db, tenantId);
  if (!enabled) return { enabled, lastRunAt: null, nextRunAt: null };
  const linked = await db
    .select({ email: providerAccounts.accountEmail })
    .from(providerAccounts)
    .where(and(eq(providerAccounts.providerId, "xingchi"), eq(providerAccounts.tenantId, tenantId)));
  const emails = new Set(linked.map((account) => account.email?.trim().toLowerCase() ?? "").filter((email) => email.length > 0));
  if (emails.size === 0) return { enabled, lastRunAt: null, nextRunAt: null };
  const snapshot = await readXingchiBalanceSnapshot();
  const accounts = (snapshot?.accounts ?? []).filter((account) => emails.has(account.email.trim().toLowerCase()));
  const nowMs = Date.now();
  return {
    enabled,
    lastRunAt: lastRunByTenant.get(tenantId) ?? null,
    nextRunAt: nextScheduledClaim(accounts, nowMs) ?? nextVendorMidnight(nowMs),
  };
}

/**
 * Registers the recurring task and a one-shot startup pass.
 *
 * The startup pass is separate from the interval because the registry's first
 * tick lands a whole interval after boot; an operator who just enabled the
 * toggle should see a claim today, not after the next restart's tick.
 */
export function registerXingchiAutoClaimTask(
  scheduledTasks: ScheduledTaskRegistry,
  db: LianRouterDatabase,
): void {
  scheduledTasks.register({
    name: "xingchi-auto-claim",
    intervalMs: TICK_INTERVAL_MS,
    run: () => runXingchiAutoClaim(db),
  });
  const startup = setTimeout(() => void runXingchiAutoClaim(db), STARTUP_DELAY_MS);
  if (typeof startup.unref === "function") startup.unref();
}
