/**
 * Freepi vendor-session store and live allowance reader.
 *
 * Two responsibilities that belong together because they share one credential:
 *
 *   1. **Persistence** — the Clerk cookie bundle, encrypted, keyed by
 *      `(tenant, email)` so re-linking the same identity updates rather than
 *      duplicates.
 *   2. **Live read** — fetch `/dashboard/usage` and `/api/sponsored-account`
 *      with that bundle and hand back the allowance, the counters and the key
 *      list.
 *
 * The read fails closed. A 3xx to `/sign-in` means the bundle is dead and the
 * caller must be told `needs_login`; a 200 whose markup no longer matches the
 * parser means the vendor changed the page, which is also "no number" — never a
 * zero, because a zero renders as "spent" and that is a different fact.
 */
import { and, eq, sql } from "drizzle-orm";
import type { LianRouterDatabase } from "../../../persistence/postgres";
import { freepiVendorSessions } from "../../../persistence/schema";
import { decryptCredentialToString, encryptCredential } from "../../../security/crypto";
import {
  isFreepiSignInRedirect,
  parseFreepiAllowance,
  parseFreepiSponsoredAccount,
  parseFreepiUsage,
  type FreepiAccountState,
} from "./freepi-account";
import { FREEPI_DASHBOARD_ORIGIN } from "./freepi-account";

/** Cookie name/value pairs the Clerk session needs. */
export type FreepiCookieJar = Readonly<Record<string, string>>;

export interface FreepiVendorSessionResponse {
  readonly id: string;
  readonly email: string;
  readonly status: "connected" | "needs_login";
  readonly referralCode: string | null;
  readonly lastReadAt: string | null;
  readonly connectedAt: string;
}

export interface FreepiVendorSessionStore {
  save(tenantId: string, input: {
    readonly email: string;
    readonly cookies: FreepiCookieJar;
    readonly referralCode?: string | null;
  }): Promise<FreepiVendorSessionResponse>;
  delete(tenantId: string, id: string): Promise<boolean>;
  list(tenantId: string): Promise<readonly FreepiVendorSessionResponse[]>;
  /** The stored bundle for one row, or `null` when it does not exist / is not the caller's. */
  cookies(tenantId: string, id: string): Promise<FreepiCookieJar | null>;
  /** Records a successful read so the card can say when the number was taken. */
  markRead(tenantId: string, id: string): Promise<void>;
}

const READ_TIMEOUT_MS = 20_000;

function cookieHeader(jar: FreepiCookieJar): string {
  return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join("; ");
}

/** Reads one dashboard page with the stored bundle and classifies the answer. */
export async function readFreepiDashboardPage(
  jar: FreepiCookieJar,
  path: string,
  fetcher: typeof fetch = fetch,
): Promise<{ kind: "ok"; html: string } | { kind: "needs_login" } | { kind: "unavailable" }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const response = await fetcher(`${FREEPI_DASHBOARD_ORIGIN}${path}`, {
      method: "GET",
      redirect: "manual",
      headers: {
        cookie: cookieHeader(jar),
        accept: "text/html,application/xhtml+xml",
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      },
      signal: controller.signal,
    });
    if (isFreepiSignInRedirect(response)) return { kind: "needs_login" };
    if (!response.ok) return { kind: "unavailable" };
    return { kind: "ok", html: await response.text() };
  } catch {
    return { kind: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads the whole account state in two requests.
 *
 * The two reads are independent, so they run together; a failure in one does
 * not blank the other. `needsLogin` is true only when the *usage* page asked
 * for a sign-in — that is the page whose absence means the session is dead.
 */
export async function readFreepiAccountState(
  jar: FreepiCookieJar,
  fetcher: typeof fetch = fetch,
): Promise<FreepiAccountState> {
  const [usagePage, sponsored] = await Promise.all([
    readFreepiDashboardPage(jar, "/dashboard/usage", fetcher),
    readFreepiJson(jar, "/api/sponsored-account", fetcher),
  ]);
  const needsLogin = usagePage.kind === "needs_login";
  const allowance = usagePage.kind === "ok" ? parseFreepiAllowance(usagePage.html) : null;
  const usage = usagePage.kind === "ok" ? parseFreepiUsage(usagePage.html) : null;
  const parsed = sponsored === null ? null : parseFreepiSponsoredAccount(sponsored);
  return {
    keys: parsed?.keys ?? [],
    allowance,
    usage,
    suspended: parsed?.suspended ?? false,
    needsLogin,
  };
}

async function readFreepiJson(
  jar: FreepiCookieJar,
  path: string,
  fetcher: typeof fetch,
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const response = await fetcher(`${FREEPI_DASHBOARD_ORIGIN}${path}`, {
      method: "GET",
      redirect: "manual",
      headers: { cookie: cookieHeader(jar), accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class DrizzleFreepiVendorSessionStore implements FreepiVendorSessionStore {
  constructor(private readonly db: LianRouterDatabase) {}

  async save(tenantId: string, input: {
    readonly email: string;
    readonly cookies: FreepiCookieJar;
    readonly referralCode?: string | null;
  }): Promise<FreepiVendorSessionResponse> {
    const email = input.email.trim().toLowerCase();
    const ciphertext = encryptCredential(JSON.stringify(input.cookies));
    const rows = await this.db.insert(freepiVendorSessions).values({
      tenantId,
      email,
      cookiesCiphertext: ciphertext,
      referralCode: input.referralCode ?? null,
    }).onConflictDoUpdate({
      target: [freepiVendorSessions.tenantId, freepiVendorSessions.email],
      set: {
        cookiesCiphertext: ciphertext,
        referralCode: input.referralCode ?? sql`${freepiVendorSessions.referralCode}`,
        updatedAt: new Date(),
      },
    }).returning();
    const row = rows[0];
    if (!row) throw new Error("Freepi vendor session was not saved");
    return toResponse(row);
  }

  async delete(tenantId: string, id: string): Promise<boolean> {
    const rows = await this.db.delete(freepiVendorSessions)
      .where(and(eq(freepiVendorSessions.tenantId, tenantId), eq(freepiVendorSessions.id, id)))
      .returning({ id: freepiVendorSessions.id });
    return rows.length > 0;
  }

  async list(tenantId: string): Promise<readonly FreepiVendorSessionResponse[]> {
    const rows = await this.db.select().from(freepiVendorSessions)
      .where(eq(freepiVendorSessions.tenantId, tenantId))
      .orderBy(freepiVendorSessions.connectedAt, freepiVendorSessions.id);
    return rows.map(toResponse);
  }

  async cookies(tenantId: string, id: string): Promise<FreepiCookieJar | null> {
    const rows = await this.db.select().from(freepiVendorSessions)
      .where(and(eq(freepiVendorSessions.tenantId, tenantId), eq(freepiVendorSessions.id, id)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    try {
      const parsed = JSON.parse(decryptCredentialToString(row.cookiesCiphertext)) as unknown;
      if (typeof parsed !== "object" || parsed === null) return null;
      const jar: Record<string, string> = {};
      for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string") jar[name] = value;
      }
      return Object.keys(jar).length > 0 ? jar : null;
    } catch {
      return null;
    }
  }

  async markRead(tenantId: string, id: string): Promise<void> {
    await this.db.update(freepiVendorSessions)
      .set({ lastReadAt: new Date(), updatedAt: new Date() })
      .where(and(eq(freepiVendorSessions.tenantId, tenantId), eq(freepiVendorSessions.id, id)));
  }
}

function toResponse(row: typeof freepiVendorSessions.$inferSelect): FreepiVendorSessionResponse {
  return {
    id: row.id,
    email: row.email,
    status: "connected",
    referralCode: row.referralCode,
    lastReadAt: row.lastReadAt?.toISOString() ?? null,
    connectedAt: row.connectedAt.toISOString(),
  };
}
