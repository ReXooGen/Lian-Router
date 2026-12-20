import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import { ENV_PATH, readEnvFile } from "./ops-env-utils";
import { getDb, type LianRouterDatabase } from "../src/persistence/postgres";
import { providerAccounts, xingchiVendorSessions } from "../src/persistence/schema";
import { DrizzleXingchiVendorSessionStore } from "../src/providers/integrations/xingchi/xingchi-vendor-session-store";

/**
 * Pushes `data/xingchi-accounts.json` into `xingchi_vendor_sessions`.
 *
 * The registration runner and the gateway disagree about where a Xingchi
 * session lives. The runner appends its refreshed pair to the JSON file; the
 * gateway only reads the table. Nothing bridged the two, so an account whose
 * token had been rotated in the file still rendered "needs sign-in" in the
 * console — eight of thirteen did exactly that, and it read as if the vendor
 * had banned them. The file said the session was alive, the table said it was
 * dead, and the table is what routes.
 *
 * `save()` upserts on `(tenant_id, email)`, so the row keeps its id and every
 * `provider_accounts.vendor_session_id` pointing at it keeps pointing at it.
 * Re-running therefore converges instead of duplicating, which is what makes it
 * safe on a timer.
 */

/**
 * Remaining validity a token needs before the copy is worth making.
 *
 * Copying an already-expired token would overwrite a row the gateway could
 * still rotate, and the copy carries nothing the gateway did not already have.
 */
export const MIN_REMAINING_MS = 60_000;

export interface FileAccount {
  readonly email?: unknown;
  readonly access_token?: unknown;
  readonly refresh_token?: unknown;
  readonly access_expires_at?: unknown;
}

export interface SyncCandidate {
  readonly email: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: string;
}

export type SkipReason = "missing_fields" | "expired" | "duplicate";

export interface SyncSkip {
  readonly email: string;
  readonly reason: SkipReason;
}

export interface SyncPlan {
  readonly candidates: readonly SyncCandidate[];
  readonly skipped: readonly SyncSkip[];
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

/**
 * Splits the file into sessions worth copying and sessions that are not.
 *
 * Pure, so the timer's decisions are testable without a database or a vendor.
 * The first entry for an address wins: the runner appends, and a later repeat
 * is usually a second run writing the same account, whose token the earlier
 * rotation may already have retired.
 */
export function planSync(
  accounts: readonly FileAccount[],
  now: number = Date.now(),
): SyncPlan {
  const candidates: SyncCandidate[] = [];
  const skipped: SyncSkip[] = [];
  const seen = new Set<string>();

  for (const account of accounts) {
    const rawEmail = text(account.email);
    const accessToken = text(account.access_token);
    const refreshToken = text(account.refresh_token);
    const expiresAt = text(account.access_expires_at);
    if (rawEmail === null || accessToken === null || refreshToken === null || expiresAt === null) {
      skipped.push({ email: rawEmail ?? "(no email)", reason: "missing_fields" });
      continue;
    }
    const email = rawEmail.toLowerCase();
    if (seen.has(email)) {
      skipped.push({ email, reason: "duplicate" });
      continue;
    }
    seen.add(email);
    const deadline = Date.parse(expiresAt);
    if (!Number.isFinite(deadline) || deadline - now <= MIN_REMAINING_MS) {
      skipped.push({ email, reason: "expired" });
      continue;
    }
    candidates.push({ email, accessToken, refreshToken, expiresAt });
  }

  return { candidates, skipped };
}

/**
 * Where the running gateway expects its files.
 *
 * `xingchi-session.ts` resolves the accounts file as
 * `join(process.cwd(), "data", "xingchi-accounts.json")`, and the deployment
 * runs with its cwd at the release root — one level *above* this checkout, with
 * its own `data/` and `.env`. Anchoring on this module's location instead picked
 * up the checkout's dev `data/` directory and quietly synced the wrong file, so
 * both paths follow the same anchor the gateway uses.
 */
const runtimeRoot = (): string => process.cwd();

/** Tenant the existing Xingchi accounts hang off; `null` before the first one exists. */
async function resolveTenantId(db: LianRouterDatabase): Promise<string | null> {
  const rows = await db
    .selectDistinct({ tenantId: providerAccounts.tenantId })
    .from(providerAccounts)
    .where(sql`${providerAccounts.providerId} = 'xingchi'`);
  for (const row of rows) {
    if (row.tenantId !== null) return row.tenantId;
  }
  return null;
}

async function main(): Promise<void> {
  const cwdEnv = resolve(runtimeRoot(), ".env");
  const env = await readEnvFile(existsSync(cwdEnv) ? cwdEnv : ENV_PATH);
  for (const [key, value] of Object.entries(env)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }

  const accountsFile = join(runtimeRoot(), "data", "xingchi-accounts.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(accountsFile, "utf8"));
  } catch (error) {
    // Missing file is the normal state before the first run, and an unreadable
    // one is the timer's problem to retry, not a reason to fail the unit.
    console.log(`xingchi session sync: cannot read ${accountsFile} — ${(error as Error).message}`);
    return;
  }
  const accounts: FileAccount[] = Array.isArray(parsed) ? (parsed as FileAccount[]) : [];
  const plan = planSync(accounts);
  for (const skip of plan.skipped) {
    console.log(`  skip  ${skip.email.padEnd(34)} ${skip.reason}`);
  }
  if (plan.candidates.length === 0) {
    console.log("xingchi session sync: nothing in the file is still worth copying.");
    return;
  }

  const db = getDb();
  const tenantId = await resolveTenantId(db);
  if (tenantId === null) {
    console.log("xingchi session sync: no xingchi provider account exists yet, so there is no tenant to write into.");
    return;
  }

  const store = new DrizzleXingchiVendorSessionStore(db);
  // Read once, so a timer run that finds nothing new writes nothing. The file
  // only changes when a registration run appends to it; without this compare,
  // every tick would rewrite every row and burn the table's write amplification
  // for no change in state.
  const current = new Map(
    (await store.tokens(tenantId)).map((token) => [token.email.toLowerCase(), token]),
  );

  let written = 0;
  for (const candidate of plan.candidates) {
    const existing = current.get(candidate.email);
    if (
      existing !== undefined &&
      existing.access === candidate.accessToken &&
      existing.refresh === candidate.refreshToken &&
      Date.parse(existing.expiresAt ?? "") === Date.parse(candidate.expiresAt)
    ) {
      console.log(`  ok    ${candidate.email.padEnd(34)} already current`);
      continue;
    }
    await store.save(tenantId, {
      email: candidate.email,
      accessToken: candidate.accessToken,
      refreshToken: candidate.refreshToken,
      expiresAt: candidate.expiresAt,
      plan: "",
      balance: null,
      bnd: null,
    });
    written += 1;
    console.log(`  sync  ${candidate.email.padEnd(34)} exp=${candidate.expiresAt.slice(0, 16)}`);
  }

  const total = await db.select({ id: xingchiVendorSessions.id }).from(xingchiVendorSessions);
  console.log(
    `xingchi session sync: ${written} written, ${plan.candidates.length - written} already current, ${plan.skipped.length} skipped, ${total.length} rows total.`,
  );
}

if (import.meta.main) await main();
