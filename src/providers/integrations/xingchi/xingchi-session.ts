/**
 * xingchi dashboard sessions.
 *
 * The gateway stores `sk-` keys for inference, and those only authenticate
 * `/v1/*`. Everything that reads account state — balance, daily check-in —
 * lives behind `/api/v1/user/*`, which accepts a dashboard session JWT and
 * nothing else; an `sk-` key answers `401 INVALID_TOKEN` there. A session JWT
 * lasts a day, so the durable credential is the refresh token.
 *
 * **Refresh tokens are single-use.** `/api/v1/auth/refresh` retires the token
 * it was handed and answers with the next pair, so every caller must persist
 * the replacement before doing anything else. That is why the rotation write
 * sits immediately after the refresh and outside any later `try`: a failure
 * further down must not leave the file holding a token the vendor has already
 * killed.
 *
 * Two processes touch the file — the host's balance timer and a dashboard
 * check-in click — so every refresh runs under an exclusive lock file. Without
 * it, both would present the same token, one would win, and the loser would
 * burn the credential for good.
 */
import { readFile, writeFile, rename, chmod, unlink, open, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

export const XINGCHI_BASE = "https://xingchiapi.com";

export interface XingchiAccount {
  email: string;
  refresh_token: string;
  refreshed_at?: string;
  /**
   * Cached dashboard JWT from the last rotation, with its own expiry.
   *
   * A session lasts a day while the refresh token is single-use; keeping the
   * access token lets a read (stats, profile) reuse the session instead of
   * burning the month's rotation on every dialog open. Absent on older files.
   */
  access_token?: string;
  access_expires_at?: string;
  /** Vendor stamps carried from a pasted import; kept so a rewrite does not drop them. */
  expires_at?: number | string;
  b64?: string;
  bnd?: string;
  imported_at?: number;
  captured_at?: number;
  captured_from?: string;
}

export interface XingchiCheckinState {
  readonly enabled: boolean;
  readonly claimedToday: boolean;
  readonly amount: number | null;
  readonly nextClaimAt: string | null;
}

const REFRESH_TIMEOUT_MS = 20_000;
const LOCK_STALE_MS = 90_000;

const accountsPath = (): string =>
  join(process.cwd(), "data", "xingchi-accounts.json");
const lockPath = (): string => `${accountsPath()}.lock`;

async function readAccounts(): Promise<XingchiAccount[]> {
  const raw = await readFile(accountsPath(), "utf8");
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed as XingchiAccount[]) : [];
}

async function writeAccounts(accounts: XingchiAccount[]): Promise<void> {
  const target = accountsPath();
  const tmp = `${target}.tmp`;
  await writeFile(tmp, JSON.stringify(accounts, null, 2), { mode: 0o600 });
  await rename(tmp, target);
  await chmod(target, 0o600);
}

/** Exclusive lock; a lock older than the stale window is reclaimed. */
async function withLock<T>(work: () => Promise<T>): Promise<T> {
  const path = lockPath();
  for (;;) {
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.close();
      break;
    } catch {
      const info = await stat(path).catch(() => null);
      if (info !== null && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await unlink(path).catch(() => undefined);
        continue;
      }
      await sleep(250);
    }
  }
  try {
    return await work();
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

interface RefreshOutcome {
  readonly email: string;
  readonly access: string | null;
  readonly error: string | null;
}

/** Reads the sessions file without rotating anything; empty when it is absent. */
export async function listSessions(): Promise<XingchiAccount[]> {
  try {
    return await readAccounts();
  } catch {
    return [];
  }
}

export interface LinkedSessionInput {
  readonly email: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: string;
  readonly b64?: string;
  readonly bnd?: string;
}

/**
 * Writes a session captured from the vendor dashboard.
 *
 * Upsert by email, never by guess: the operator may re-link the same address to
 * refresh its tokens, but a different address must go through its own row.
 * The refresh token is preserved when the new capture does not carry one, so a
 * paste that only includes the access token cannot blank the durable half.
 */
export async function persistLinkedSession(input: LinkedSessionInput): Promise<XingchiAccount> {
  const email = input.email.trim();
  return withLock(async () => {
    let accounts: XingchiAccount[];
    try {
      accounts = await readAccounts();
    } catch {
      accounts = [];
    }
    const existing = accounts.find((entry) => entry.email.toLowerCase() === email.toLowerCase());
    const now = new Date().toISOString();
    if (existing !== undefined) {
      existing.access_token = input.accessToken;
      if (input.refreshToken !== undefined && input.refreshToken.length > 0) {
        existing.refresh_token = input.refreshToken;
      }
      existing.refreshed_at = now;
      if (input.expiresAt !== undefined) existing.access_expires_at = input.expiresAt;
      if (input.b64 !== undefined) existing.b64 = input.b64;
      if (input.bnd !== undefined) existing.bnd = input.bnd;
      await writeAccounts(accounts);
      return existing;
    }
    const created: XingchiAccount = {
      email,
      refresh_token: input.refreshToken ?? "",
      refreshed_at: now,
      access_token: input.accessToken,
      ...(input.expiresAt !== undefined ? { access_expires_at: input.expiresAt } : {}),
      ...(input.b64 !== undefined ? { b64: input.b64 } : {}),
      ...(input.bnd !== undefined ? { bnd: input.bnd } : {}),
    };
    accounts.push(created);
    await writeAccounts(accounts);
    return created;
  });
}

/** The `exp` claim in milliseconds, or null when the token is not a readable JWT. */
function jwtExpiry(token: string): number | null {
  const part = token.split(".")[1];
  if (part === undefined) return null;
  try {
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof claims.exp === "number" ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Rotates one account's refresh token and returns its access token.
 *
 * The caller owns the lock and the persist step: `refreshAllAccounts` writes
 * after every rotation (a crash must not leave the file holding a token the
 * vendor already retired), while `refreshAccount` writes once for its single
 * account.
 */
async function attemptRefresh(
  account: XingchiAccount,
  fetcher: typeof fetch,
): Promise<RefreshOutcome & { readonly rotated: boolean }> {
  try {
    const res = await fetcher(`${XINGCHI_BASE}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "omp/19.3.0" },
      body: JSON.stringify({ refresh_token: account.refresh_token }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    const body = res.ok ? ((await res.json()) as Record<string, unknown>) : null;
    const data = (body?.["data"] ?? body ?? {}) as Record<string, unknown>;

    let rotated = false;
    const nextRefresh = data["refresh_token"];
    if (typeof nextRefresh === "string" && nextRefresh.length > 0) {
      if (nextRefresh !== account.refresh_token) {
        account.refresh_token = nextRefresh;
        account.refreshed_at = new Date().toISOString();
        rotated = true;
      }
    }

    const access = data["access_token"] ?? data["token"];
    const accessToken = typeof access === "string" && access.length > 0 ? access : null;
    if (accessToken !== null) {
      account.access_token = accessToken;
      const expiry = jwtExpiry(accessToken);
      if (expiry !== null) account.access_expires_at = new Date(expiry).toISOString();
      rotated = true;
    }
    return {
      email: account.email,
      access: accessToken,
      error: accessToken === null ? `refresh HTTP ${res.status}` : null,
      rotated,
    };
  } catch (error) {
    return {
      email: account.email,
      access: null,
      error: String(error).slice(0, 120),
      rotated: false,
    };
  }
}

export async function refreshAllAccounts(
  fetcher: typeof fetch = fetch,
): Promise<RefreshOutcome[]> {
  return withLock(async () => {
    let accounts: XingchiAccount[];
    try {
      accounts = await readAccounts();
    } catch {
      return [];
    }
    const outcomes: RefreshOutcome[] = [];
    for (const account of accounts) {
      const { rotated, ...outcome } = await attemptRefresh(account, fetcher);
      outcomes.push(outcome);
      if (rotated) await writeAccounts(accounts);
    }
    return outcomes;
  });
}

/**
 * Rotates one account and returns its access token.
 *
 * The stats surface needs one account, and every rotation burns a single-use
 * token; refreshing the other nine to read one would be a cost with no reader.
 * `null` means the address is not in the accounts file.
 */
export async function refreshAccount(
  email: string,
  fetcher: typeof fetch = fetch,
): Promise<RefreshOutcome | null> {
  const target = email.trim().toLowerCase();
  return withLock(async () => {
    let accounts: XingchiAccount[];
    try {
      accounts = await readAccounts();
    } catch {
      return null;
    }
    const account = accounts.find((entry) => entry.email.toLowerCase() === target);
    if (account === undefined) return null;
    // A still-valid cached session beats a rotation: reads do not need a new
    // token, and every rotation retires one the other copies could be using.
    const cachedUntil =
      account.access_expires_at === undefined ? 0 : Date.parse(account.access_expires_at);
    if (
      account.access_token !== undefined &&
      Number.isFinite(cachedUntil) &&
      cachedUntil - Date.now() > 60_000
    ) {
      return { email: account.email, access: account.access_token, error: null };
    }
    const { rotated, ...outcome } = await attemptRefresh(account, fetcher);
    if (rotated) await writeAccounts(accounts);
    return outcome;
  });
}

/**
 * Why a profile read produced no profile.
 *
 * "The vendor refused this token" and "the vendor never answered" look the same
 * to a caller that only sees `null`, but they mean opposite things to the
 * operator: one sends them to re-link a perfectly good session, the other says
 * try again later. The distinction also decides whether a transport error is
 * allowed to escape; it never is.
 */
export type ProfileRead =
  | { readonly kind: "ok"; readonly data: Record<string, unknown> }
  | { readonly kind: "rejected" }
  | { readonly kind: "unreachable" };

export async function readProfileOutcome(
  access: string,
  fetcher: typeof fetch = fetch,
): Promise<ProfileRead> {
  let res: Response;
  try {
    res = await fetcher(`${XINGCHI_BASE}/api/v1/user/profile`, {
      headers: { authorization: `Bearer ${access}`, accept: "application/json" },
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
  } catch {
    return { kind: "unreachable" };
  }
  if (!res.ok) return { kind: "rejected" };
  try {
    const body = (await res.json()) as Record<string, unknown>;
    const data = (body["data"] ?? null) as Record<string, unknown> | null;
    return data === null ? { kind: "rejected" } : { kind: "ok", data };
  } catch {
    return { kind: "unreachable" };
  }
}

export async function readProfile(
  access: string,
  fetcher: typeof fetch = fetch,
): Promise<Record<string, unknown> | null> {
  const outcome = await readProfileOutcome(access, fetcher);
  return outcome.kind === "ok" ? outcome.data : null;
}

export async function readCheckinState(
  access: string,
  fetcher: typeof fetch = fetch,
): Promise<XingchiCheckinState | null> {
  const res = await fetcher(`${XINGCHI_BASE}/api/v1/user/checkin`, {
    headers: { authorization: `Bearer ${access}`, accept: "application/json" },
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as Record<string, unknown>;
  const data = (body["data"] ?? body) as Record<string, unknown>;
  return {
    enabled: data["enabled"] === true,
    claimedToday: data["claimed_today"] === true,
    amount: typeof data["amount"] === "number" ? data["amount"] : null,
    nextClaimAt: typeof data["next_claim_at"] === "string" ? data["next_claim_at"] : null,
  };
}

export interface XingchiClaimResult {
  readonly email: string;
  readonly state: "claimed" | "already" | "disabled" | "failed";
  readonly amount: number | null;
  readonly message: string;
}

/** Posts the daily claim. A 409 is success in disguise: the credit is there. */
export async function claimCheckin(
  email: string,
  access: string,
  fetcher: typeof fetch = fetch,
): Promise<XingchiClaimResult> {
  const res = await fetcher(`${XINGCHI_BASE}/api/v1/user/checkin`, {
    method: "POST",
    headers: { authorization: `Bearer ${access}`, accept: "application/json" },
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });
  const raw = await res.text();
  let code: string | null = null;
  let amount: number | null = null;
  try {
    const body = JSON.parse(raw) as Record<string, unknown>;
    const data = (body["data"] ?? body) as Record<string, unknown>;
    code = typeof data["reason"] === "string" ? data["reason"] : null;
    if (typeof data["amount"] === "number") amount = data["amount"];
    if (code === null && typeof body["reason"] === "string") code = body["reason"];
  } catch {
    // Non-JSON body: the status code is the only signal.
  }
  if (res.ok) return { email, state: "claimed", amount, message: "Claimed" };
  if (res.status === 409) return { email, state: "already", amount, message: "Already claimed today" };
  if (code !== null && code.includes("DISABLED"))
    return { email, state: "disabled", amount, message: "Check-in disabled for this account" };
  return { email, state: "failed", amount, message: raw.slice(0, 200) || `HTTP ${res.status}` };
}
