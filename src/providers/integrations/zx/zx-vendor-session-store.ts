import { and, eq } from "drizzle-orm";
import type { LianRouterDatabase } from "../../../persistence/postgres";
import { providerAccounts, zxVendorSessions } from "../../../persistence/schema";
import { decryptCredentialToString, encryptCredential } from "../../../security/crypto";
import type { ZxProfile } from "./zx-session";

export type ZxWebCookieState = "unknown" | "valid" | "expired";
export interface ZxVendorSessionResponse {
  readonly id: string;
  readonly username: string;
  readonly email: string | null;
  readonly hasWebCookie: boolean;
  /** Last known state of the stored www.12zx.net cookie; `unknown` before the first probe. */
  readonly webCookieState: ZxWebCookieState;
  readonly webCookieCheckedAt: string | null;
  readonly connectedAt: string;
}
function cookieState(value: string | null): ZxWebCookieState {
  return value === "valid" || value === "expired" ? value : "unknown";
}
export interface ZxVendorSessionSecrets extends ZxVendorSessionResponse {
  readonly accessToken: string;
  readonly webCookie: string | null;
  readonly webUserId: string | null;
}
export interface ZxVendorSessionStore {
  save(tenantId: string, profile: ZxProfile, accessToken: string, webCookie?: string | null, webUserId?: string | null): Promise<ZxVendorSessionResponse>;
  list(tenantId: string): Promise<readonly ZxVendorSessionResponse[]>;
  get(tenantId: string, id: string): Promise<ZxVendorSessionSecrets | null>;
  setWebCookie(tenantId: string, id: string, cookie: string, webUserId: string): Promise<boolean>;
  /** Records the result of probing a stored cookie, so the dashboard can stop claiming it is healthy. */
  markWebCookieState(tenantId: string, id: string, state: ZxWebCookieState): Promise<boolean>;
  /** Tenants holding at least one 12ZX session; the health sweep walks tenants, not rows. */
  listTenantIds(): Promise<readonly string[]>;
  delete(tenantId: string, id: string): Promise<boolean>;
}
export class DrizzleZxVendorSessionStore implements ZxVendorSessionStore {
  constructor(private readonly db: LianRouterDatabase) {}
  async save(tenantId: string, profile: ZxProfile, accessToken: string, webCookie: string | null = null, webUserId: string | null = null): Promise<ZxVendorSessionResponse> {
    const rows = await this.db.insert(zxVendorSessions).values({
      tenantId, username: profile.username, email: profile.email, accessCiphertext: encryptCredential(accessToken),
      webCookieCiphertext: webCookie ? encryptCredential(webCookie) : null, webUserId,
    }).onConflictDoUpdate({ target: [zxVendorSessions.tenantId, zxVendorSessions.username], set: {
      email: profile.email, accessCiphertext: encryptCredential(accessToken),
      ...(webCookie ? { webCookieCiphertext: encryptCredential(webCookie), webUserId, webCookieState: "valid" as const, webCookieCheckedAt: new Date() } : {}), updatedAt: new Date(),
    }}).returning();
    const row = rows[0];
    if (!row) throw new Error("12ZX session was not saved");
    return { id: row.id, username: row.username, email: row.email, hasWebCookie: row.webCookieCiphertext !== null, webCookieState: cookieState(row.webCookieState), webCookieCheckedAt: row.webCookieCheckedAt?.toISOString() ?? null, connectedAt: row.connectedAt.toISOString() };
  }
  async list(tenantId: string): Promise<readonly ZxVendorSessionResponse[]> {
    const rows = await this.db.select().from(zxVendorSessions).where(eq(zxVendorSessions.tenantId, tenantId));
    return rows.map(row => ({ id: row.id, username: row.username, email: row.email, hasWebCookie: row.webCookieCiphertext !== null, webCookieState: cookieState(row.webCookieState), webCookieCheckedAt: row.webCookieCheckedAt?.toISOString() ?? null, connectedAt: row.connectedAt.toISOString() }));
  }
  async get(tenantId: string, id: string): Promise<ZxVendorSessionSecrets | null> {
    const [row] = await this.db.select().from(zxVendorSessions).where(and(eq(zxVendorSessions.id, id), eq(zxVendorSessions.tenantId, tenantId))).limit(1);
    if (!row) return null;
    return { id: row.id, username: row.username, email: row.email, hasWebCookie: row.webCookieCiphertext !== null, webCookieState: cookieState(row.webCookieState), webCookieCheckedAt: row.webCookieCheckedAt?.toISOString() ?? null, connectedAt: row.connectedAt.toISOString(), accessToken: decryptCredentialToString(row.accessCiphertext), webCookie: row.webCookieCiphertext === null ? null : decryptCredentialToString(row.webCookieCiphertext), webUserId: row.webUserId };
  }
  async setWebCookie(tenantId: string, id: string, cookie: string, webUserId: string): Promise<boolean> {
    const rows = await this.db.update(zxVendorSessions).set({ webCookieCiphertext: encryptCredential(cookie), webUserId, webCookieState: "valid", webCookieCheckedAt: new Date(), updatedAt: new Date() }).where(and(eq(zxVendorSessions.id, id), eq(zxVendorSessions.tenantId, tenantId))).returning({ id: zxVendorSessions.id });
    return rows.length > 0;
  }
  async listTenantIds(): Promise<readonly string[]> {
    const rows = await this.db.selectDistinct({ tenantId: zxVendorSessions.tenantId }).from(zxVendorSessions);
    return rows.flatMap(row => (row.tenantId === null ? [] : [row.tenantId]));
  }
  async markWebCookieState(tenantId: string, id: string, state: ZxWebCookieState): Promise<boolean> {
    const rows = await this.db.update(zxVendorSessions).set({ webCookieState: state, webCookieCheckedAt: new Date(), updatedAt: new Date() }).where(and(eq(zxVendorSessions.id, id), eq(zxVendorSessions.tenantId, tenantId))).returning({ id: zxVendorSessions.id });
    return rows.length > 0;
  }
  async delete(tenantId: string, id: string): Promise<boolean> {
    return this.db.transaction(async tx => {
      const [owned] = await tx.select({ id: zxVendorSessions.id }).from(zxVendorSessions).where(and(eq(zxVendorSessions.id, id), eq(zxVendorSessions.tenantId, tenantId))).for("update");
      if (!owned) return false;
      await tx.update(providerAccounts).set({ zxVendorSessionId: null, accountEmail: null }).where(and(eq(providerAccounts.zxVendorSessionId, id), eq(providerAccounts.tenantId, tenantId)));
      const rows = await tx.delete(zxVendorSessions).where(and(eq(zxVendorSessions.id, id), eq(zxVendorSessions.tenantId, tenantId))).returning({ id: zxVendorSessions.id });
      return rows.length > 0;
    });
  }
}
