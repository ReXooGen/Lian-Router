/**
 * Freepi console routes: link a dashboard session, read its allowance.
 *
 * Three routes, all `dashboard:read` or `dashboard:write` and all scoped to the
 * caller's tenant:
 *
 *   - `GET  /quota/freepi-sessions`      — list linked identities
 *   - `POST /quota/freepi-sessions`      — store a cookie bundle pasted from a
 *                                          signed-in browser, then verify it by
 *                                          reading the usage page once
 *   - `GET  /quota/freepi-allowance`     — read the allowance + counters live
 *   - `DELETE /quota/freepi-sessions/:id`— forget one bundle
 *
 * Verification on save is deliberate: a bundle that cannot read the page is
 * not a link, and storing it would make the card render "unavailable" forever
 * with no hint about why. The save either proves the bundle answers or it
 * returns `needs_login` and stores nothing.
 */
import { t } from "elysia";
import type { Elysia } from "elysia";
import { requireTenantScope } from "../shared/errors";
import type { ConsoleAccessResolver } from "../auth/access";
import {
  readFreepiAccountState,
  type FreepiVendorSessionStore,
} from "../../providers/integrations/freepi/freepi-vendor-session-store";
import {
  FREEPI_DASHBOARD_URL,
  FREEPI_MODELS_URL,
  FREEPI_SERVED_MODEL_ID,
  FREEPI_REFERRAL_CODE,
  FREEPI_SIGN_UP_URL,
} from "../../providers/integrations/freepi/freepi-onboarding-config";
import {
  FREEPI_CATALOG,
  FREEPI_GROUP_LABELS,
  type FreepiCatalogEntry,
} from "../../providers/integrations/freepi/freepi-models";
import {
  fetchFreepiClientVersion,
  FREEPI_CLIENT_VERSION_URL,
} from "../../providers/integrations/freepi/freepi-client-version";

export interface FreepiQuotaRouteDeps {
  readonly accessResolver: ConsoleAccessResolver;
  readonly freepiVendorSessions: FreepiVendorSessionStore;
  /** Injected so tests never reach the vendor. */
  readonly freepiFetcher?: typeof fetch;
}

/** The cookie names the dashboard needs; anything else is dropped before storage. */
const REQUIRED_COOKIES = ["__session", "__client_uat"] as const;

const MAX_COOKIE_LENGTH = 8_192;
const MAX_COOKIES = 16;

function sanitizeCookies(input: Record<string, string>): Record<string, string> | null {
  const out: Record<string, string> = {};
  let count = 0;
  for (const [name, value] of Object.entries(input)) {
    if (typeof value !== "string") return null;
    if (name.length === 0 || name.length > 128 || /[\u0000-\u001f\u007f;]/.test(name)) return null;
    if (value.length > MAX_COOKIE_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) return null;
    out[name] = value;
    count += 1;
    if (count > MAX_COOKIES) return null;
  }
  // The two Clerk cookies are the whole session; a bundle without them cannot
  // read anything, so reject it here rather than after a failed round trip.
  for (const required of REQUIRED_COOKIES) {
    if (!(required in out)) return null;
  }
  return out;
}

export function registerFreepiQuotaRoutes(app: Elysia, deps: FreepiQuotaRouteDeps): void {
  const fetcher = deps.freepiFetcher ?? fetch;

  app.get("/quota/freepi-sessions", async ({ request }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:read");
    const sessions = await deps.freepiVendorSessions.list(access.tenantId);
    return {
      sessions,
      registration: {
        signUpUrl: FREEPI_SIGN_UP_URL,
        signInUrl: `${FREEPI_DASHBOARD_URL.replace("/dashboard/api", "/sign-in")}`,
        dashboardUrl: FREEPI_DASHBOARD_URL,
        referralCode: FREEPI_REFERRAL_CODE,
      },
    };
  });

  app.post("/quota/freepi-sessions", {
    body: t.Object({
      email: t.String(),
      cookies: t.Record(t.String(), t.String()),
    }),
  }, async ({ request, body, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const email = body.email.trim().toLowerCase();
    if (email.length === 0 || email.length > 320 || !email.includes("@")) {
      set.status = 400;
      return { error: "Invalid email", code: "invalid_request" };
    }
    const cookies = sanitizeCookies(body.cookies);
    if (cookies === null) {
      set.status = 400;
      return { error: "Cookie bundle is incomplete or malformed", code: "invalid_cookies" };
    }
    // Prove the bundle answers before storing it: an unverified session is a
    // row that can only ever render "unavailable".
    const state = await readFreepiAccountState(cookies, fetcher);
    if (state.needsLogin) {
      set.status = 409;
      return { error: "The pasted session is not signed in", code: "needs_login" };
    }
    const saved = await deps.freepiVendorSessions.save(access.tenantId, {
      email,
      cookies,
      referralCode: FREEPI_REFERRAL_CODE,
    });
    await deps.freepiVendorSessions.markRead(access.tenantId, saved.id);
    return { session: saved, allowance: state.allowance, usage: state.usage };
  });

  app.get("/quota/freepi-allowance", async ({ request, query, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:read");
    const sessionId = typeof query.sessionId === "string" ? query.sessionId.trim() : "";
    if (sessionId.length === 0) {
      set.status = 400;
      return { error: "sessionId is required", code: "invalid_request" };
    }
    const cookies = await deps.freepiVendorSessions.cookies(access.tenantId, sessionId);
    if (cookies === null) {
      set.status = 404;
      return { error: "Vendor session not found", code: "not_found" };
    }
    const state = await readFreepiAccountState(cookies, fetcher);
    if (!state.needsLogin) await deps.freepiVendorSessions.markRead(access.tenantId, sessionId);
    return {
      available: !state.needsLogin,
      needsLogin: state.needsLogin,
      suspended: state.suspended,
      allowance: state.allowance,
      usage: state.usage,
      keys: state.keys.map((key) => ({
        id: key.id,
        // The full key is the operator's own credential and this route is
        // behind `dashboard:read` on their tenant; the prefix is enough for a
        // human to recognise it, so only that is echoed.
        prefix: key.apiKey.slice(0, 8),
        status: key.status,
        createdAt: key.createdAt,
      })),
    };
  });

  app.delete("/quota/freepi-sessions/:sessionId", async ({ request, params, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const deleted = await deps.freepiVendorSessions.delete(access.tenantId, params.sessionId);
    if (!deleted) {
      set.status = 404;
      return { error: "Vendor session not found", code: "not_found" };
    }
    return { deleted: true };
  });

  /**
   * The vendor's published catalog, grouped the way its own page groups it.
   *
   * This is the "Free, no daily limit" / "Free in your daily allowance" split
   * the operator sees on freepi.ai/models, plus the per-model allowance
   * multiplier. The legacy served flag identifies only the bundled fallback.
   * Actual registry entries are fetched separately, subject to tenant scope.
   */
  // The CLI's own catalog endpoint is public and already carries every model
  // the vendor advertises (free, allowance and premium). It is cached for a
  // minute; a failure falls back to the transcribed page so the card still
  // renders. `served` stays the API-key truth: only the bundled model answers.
  let cached: { readonly at: number; readonly rows: readonly FreepiCatalogEntry[] } | null = null;
  const catalogRows = async (): Promise<{ rows: readonly FreepiCatalogEntry[]; live: boolean }> => {
    const now = Date.now();
    if (cached !== null && now - cached.at < 60_000) return { rows: cached.rows, live: true };
    const rows = await fetchFreepiClientVersion({ ...(deps.freepiFetcher ? { fetcher: deps.freepiFetcher } : {}) });
    if (rows === null) return { rows: FREEPI_CATALOG, live: false };
    cached = { at: now, rows };
    return { rows, live: true };
  };
  app.get("/quota/freepi-catalog", async ({ request }) => {
    requireTenantScope(deps.accessResolver(request), "dashboard:read");
    const { rows, live } = await catalogRows();
    const groups = (["unlimited", "allowance", "credits", "defense"] as const).map((group) => ({
      id: group,
      title: FREEPI_GROUP_LABELS[group].title,
      note: FREEPI_GROUP_LABELS[group].note,
      models: rows.filter((entry) => entry.group === group).map((entry) => ({
        ...entry,
        served: entry.id === FREEPI_SERVED_MODEL_ID,
      })),
    }));
    return { groups, source: live ? FREEPI_CLIENT_VERSION_URL : FREEPI_MODELS_URL, live };
  });
}
