/**
 * Merges the vendor-session snapshot with the tenant's xingchi provider rows.
 *
 * The two sources answer different questions. `provider_accounts` is the truth
 * about what an operator added — an API key, a mirror of an OAuth account — so
 * it decides which rows exist. The vendor session store is the truth about who
 * is linked, and the balance snapshot carries the live numbers that only a
 * dashboard session can read. An account that carries an `sk-` key and no
 * session therefore renders as a row with unknown balance and
 * `auth: "api_key_only"`; it must never borrow a zero.
 *
 * **One vendor account is one row.** A session is bound to a provider account
 * by exactly two rules, both explicit and both exact:
 *
 *   1. the address stored on the provider row (`account_email`), or
 *   2. the row's label, compared case-insensitively after trimming, against the
 *      session email — so an account created with label = email auto-merges.
 *
 * There is no fuzzy matching, no substring match and no positional pairing: a
 * guess that lands on the wrong account would show one vendor's quota under
 * another vendor's key, and the operator could not tell it had happened.
 *
 * A session nobody claims is *not* dropped — it still carries a live balance —
 * but it is returned in `unboundSessions` rather than as a provider row, so the
 * card can tuck it into a collapsed subsection and the default view stays one
 * row per account.
 */
import type { XingchiBalanceSnapshotAccount } from "./xingchi-balance-snapshot";

export type XingchiAccountAuth = "session" | "api_key_only" | "unlinked";

/**
 * Whether the row's stored session can still talk to the vendor.
 *
 * `needs_login` is the honest answer for an access token that has expired with
 * no refresh token behind it: the row exists, the balance is readable history,
 * but no dashboard read will work until the operator re-imports a session.
 * Absent means "no live verdict yet" — the snapshot and the timer still own it.
 */
export type XingchiAuthState = "ok" | "needs_login";

/** The provider-account fields this merge needs; kept narrow for tests. */
export interface XingchiStoredAccount {
  readonly id: string;
  readonly email: string | null;
  readonly label: string | null;
  readonly status: string | null;
  readonly hasCredential: boolean;
}

/** One row as the console serves it (snapshot fields plus identity/auth). */
export interface XingchiBalanceAccount {
  readonly email: string | null;
  readonly label: string | null;
  readonly providerAccountId: string | null;
  readonly auth: XingchiAccountAuth;
  readonly balance: number | null;
  readonly frozen: number | null;
  readonly totalRecharged: number | null;
  readonly status: string | null;
  readonly checkin: XingchiBalanceSnapshotAccount["checkin"];
  readonly error: string | null;
  readonly authState?: XingchiAuthState;
}

/** A vendor session with no provider row claiming it. Collapsed by default. */
export interface XingchiUnboundSession {
  readonly email: string;
  readonly balance: number | null;
  readonly frozen: number | null;
  readonly totalRecharged: number | null;
  readonly status: string | null;
  readonly checkin: XingchiBalanceSnapshotAccount["checkin"];
  readonly error: string | null;
  readonly authState?: XingchiAuthState;
}

export interface XingchiBalanceMerge {
  readonly available: boolean;
  /** One row per provider account — the canonical set. */
  readonly accounts: readonly XingchiBalanceAccount[];
  /** Sessions no provider row claims, for the collapsed subsection. */
  readonly unboundSessions: readonly XingchiUnboundSession[];
  readonly totalBalance: number;
  readonly healthy: number;
  /** Provider-account row count. Matches the Accounts card, by construction. */
  readonly total: number;
}

/** Case- and whitespace-insensitive key. Empty and null collapse to `""`. */
function keyOf(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** One session, whether it came from the store or from the balance snapshot. */
interface SessionView {
  readonly email: string;
  readonly snap: XingchiBalanceSnapshotAccount | undefined;
}

export function mergeXingchiAccounts(
  snapshotAccounts: readonly XingchiBalanceSnapshotAccount[],
  stored: readonly XingchiStoredAccount[],
  sessionEmails: readonly string[] = [],
  options: { readonly matchLabels?: boolean } = {},
): XingchiBalanceMerge {
  const sessions = new Map<string, SessionView>();
  for (const email of sessionEmails) {
    const key = keyOf(email);
    if (key.length > 0 && !sessions.has(key)) sessions.set(key, { email: email.trim(), snap: undefined });
  }
  for (const snap of snapshotAccounts) {
    const key = keyOf(snap.email);
    if (key.length === 0) continue;
    // The snapshot carries the numbers; keep its spelling of the address.
    sessions.set(key, { email: snap.email, snap });
  }

  // Every session is claimable once. Two rows naming the same address is a
  // duplicate key, not a second copy of the session.
  const claimed = new Set<string>();

  const accounts: XingchiBalanceAccount[] = stored.map((row) => {
    const emailKey = keyOf(row.email);
    const labelKey = keyOf(row.label);
    const byAddress = emailKey.length > 0 ? sessions.get(emailKey) : undefined;
    const byLabel = options.matchLabels !== false && byAddress === undefined && labelKey.length > 0
      ? sessions.get(labelKey)
      : undefined;
    const session = byAddress ?? byLabel;
    if (session !== undefined) claimed.add(keyOf(session.email));
    const snap = session?.snap;
    return {
      email: session?.email ?? row.email,
      label: row.label,
      providerAccountId: row.id,
      auth: session !== undefined ? "session" : row.hasCredential ? "api_key_only" : "unlinked",
      balance: snap?.balance ?? null,
      frozen: snap?.frozen ?? null,
      totalRecharged: snap?.totalRecharged ?? null,
      status: snap?.status ?? row.status,
      checkin: snap?.checkin ?? null,
      error: snap?.error ?? null,
    };
  });

  // A session that no row claimed still holds a live balance; report it apart
  // instead of inventing a provider row for it.
  const unboundSessions: XingchiUnboundSession[] = [];
  for (const [key, session] of sessions) {
    if (claimed.has(key)) continue;
    const snap = session.snap;
    unboundSessions.push({
      email: session.email,
      balance: snap?.balance ?? null,
      frozen: snap?.frozen ?? null,
      totalRecharged: snap?.totalRecharged ?? null,
      status: snap?.status ?? null,
      checkin: snap?.checkin ?? null,
      error: snap?.error ?? null,
    });
  }

  // A session counted once: two rows naming the same address are a duplicate
  // key, and the vendor balance belongs to the account, not to the row.
  const counted = new Set<string>();
  let totalBalance = 0;
  let healthy = 0;
  for (const account of accounts) {
    if (account.auth !== "session" || account.email === null) continue;
    const key = keyOf(account.email);
    if (counted.has(key)) continue;
    counted.add(key);
    totalBalance += account.balance ?? 0;
    if (account.error === null) healthy += 1;
  }
  for (const session of unboundSessions) {
    const key = keyOf(session.email);
    if (counted.has(key)) continue;
    counted.add(key);
    totalBalance += session.balance ?? 0;
    if (session.error === null) healthy += 1;
  }
  return {
    available: accounts.length > 0 || unboundSessions.length > 0,
    accounts,
    unboundSessions,
    totalBalance,
    healthy,
    total: accounts.length,
  };
}
