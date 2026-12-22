import type { LianRouterDatabase } from "../persistence/postgres";
import { consoleSettings } from "../persistence/schema";
import { DrizzleZxVendorSessionStore } from "../providers/integrations/zx/zx-vendor-session-store";
import { claimZxCheckin, readZxCheckinState } from "../providers/integrations/zx/zx-session";
import type { ScheduledTaskRegistry } from "./tasks";

const attemptedToday = new Map<string, string>();
function vendorDayKey(now: number): string {
  return new Date(now + 8 * 60 * 60_000).toISOString().slice(0, 10);
}

export async function runZxAutoClaim(db: LianRouterDatabase, fetcher: typeof fetch = fetch): Promise<void> {
  const settings = await db.select({ tenantId: consoleSettings.tenantId, preferences: consoleSettings.preferences }).from(consoleSettings);
  const store = new DrizzleZxVendorSessionStore(db);
  const day = vendorDayKey(Date.now());
  for (const setting of settings) {
    if (setting.tenantId === null || setting.preferences?.zxAutoClaim !== true) continue;
    for (const session of await store.list(setting.tenantId)) {
      const key = `${setting.tenantId}:${session.id}`;
      if (attemptedToday.get(key) === day) continue;
      attemptedToday.set(key, day);
      const secrets = await store.get(setting.tenantId, session.id);
      if (!secrets) continue;
      try {
        const state = await readZxCheckinState(secrets.accessToken, fetcher);
        if (state.enabled && !state.claimedToday) await claimZxCheckin(secrets.accessToken, fetcher);
      } catch { /* one expired vendor session must not stop other opted-in tenants */ }
    }
  }
  for (const [key, attempted] of attemptedToday) if (attempted !== day) attemptedToday.delete(key);
}

export function registerZxAutoClaimTask(tasks: ScheduledTaskRegistry, db: LianRouterDatabase): void {
  tasks.register({ name: "zx-auto-claim", intervalMs: 60_000, run: () => runZxAutoClaim(db) });
}

export function resetZxAutoClaimForTests(): void {
  attemptedToday.clear();
}
