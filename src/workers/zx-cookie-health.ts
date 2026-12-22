/**
 * Keeps stored 12ZX web sessions honest.
 *
 * A `www.12zx.net` cookie is a NextAuth session and dies on its own schedule,
 * with no warning to the gateway. The balance route only probes while somebody
 * has the page open, so without this sweep an expired cookie stays labelled
 * "Web linked" until the operator next converts points and gets a failure.
 *
 * This sweep never tries to renew anything. Refreshing a dead NextAuth session
 * needs a human login (and its CAPTCHA), so the honest outcome is to mark the
 * row expired and let the dashboard ask for a fresh cookie.
 */
import type { LianRouterDatabase } from "../persistence/postgres";
import { DrizzleZxVendorSessionStore } from "../providers/integrations/zx/zx-vendor-session-store";
import { probeZxWebCookie } from "../providers/integrations/zx/zx-session";
import type { ScheduledTaskRegistry } from "./tasks";

/** Six hours: long enough to trim upstream calls, short enough to notice a dead session the same day. */
export const ZX_COOKIE_SWEEP_INTERVAL_MS = 6 * 60 * 60_000;
const PROBE_CONCURRENCY = 4;

export async function runZxCookieHealthSweep(db: LianRouterDatabase, fetcher: typeof fetch = fetch): Promise<{ checked: number; expired: number }> {
  const store = new DrizzleZxVendorSessionStore(db);
  let checked = 0;
  let expired = 0;
  const tenants = new Set(await store.listTenantIds());
  for (const tenantId of tenants) {
    const sessions = await store.list(tenantId);
    for (let offset = 0; offset < sessions.length; offset += PROBE_CONCURRENCY) {
      const wave = sessions.slice(offset, offset + PROBE_CONCURRENCY);
      await Promise.all(wave.map(async session => {
        if (!session.hasWebCookie) return;
        const secrets = await store.get(tenantId, session.id);
        if (!secrets?.webCookie) return;
        checked += 1;
        const probe = await probeZxWebCookie(secrets.webCookie, fetcher, secrets.email);
        if (probe.state === session.webCookieState && probe.state === "valid") return;
        await store.markWebCookieState(tenantId, session.id, probe.state).catch(() => undefined);
        if (probe.state === "expired") expired += 1;
      }));
    }
  }
  return { checked, expired };
}

export function registerZxCookieHealthTask(tasks: ScheduledTaskRegistry, db: LianRouterDatabase): void {
  tasks.register({ name: "zx-cookie-health", intervalMs: ZX_COOKIE_SWEEP_INTERVAL_MS, run: () => runZxCookieHealthSweep(db) });
}
