/**
 * Freepi account state: the API key, and the daily allowance behind it.
 *
 * Freepi splits into two surfaces and they authenticate differently:
 *
 *   - **Inference** (`inference.freepi.ai`) takes a bearer `ak_…` key. That is
 *     the credential a provider account stores, and it is the only thing the
 *     gateway needs to route traffic.
 *   - **The dashboard** (`freepi.ai`) is a Next.js app behind Clerk. Account
 *     state — the allowance counter, the key list — is server-rendered from the
 *     operator's Clerk session; the only JSON endpoint the dashboard itself
 *     calls is `GET /api/sponsored-account`, which returns the key list and the
 *     consent/suspension state.
 *
 * The allowance numbers are not on any JSON endpoint: they are rendered into
 * the `/dashboard/usage` HTML. Reading them therefore means fetching that page
 * with the operator's cookies and pulling three labelled values out of the
 * markup. That is fragile in a way JSON is not, so every parse fails closed —
 * a page that changes shape reports "unavailable" instead of inventing a zero.
 *
 * Measured 2026-12-13 against a live account:
 *   - allowance headline: `4,000 of 4,000 credits left today.`
 *   - tiles: `Used today`, `Resets in`, `Daily cap`, `Requests today`,
 *     `Tokens today`, `Lifetime requests`, `Credits balance`.
 */

export const FREEPI_DASHBOARD_ORIGIN = "https://freepi.ai";

/** One key as `GET /api/sponsored-account` reports it. */
export interface FreepiKey {
  readonly id: string;
  readonly apiKey: string;
  readonly createdAt: string | null;
  readonly revokedAt: string | null;
  readonly status: string;
}

/** The allowance block from `/dashboard/usage`. */
export interface FreepiAllowance {
  /** Credits remaining today, e.g. 4000. */
  readonly left: number | null;
  /** The daily cap the vendor applied, e.g. 4000. */
  readonly cap: number | null;
  /** Credits already spent today. */
  readonly used: number | null;
  /** Human "18h 46m" string the page prints; kept as text because it is a countdown. */
  readonly resetsIn: string | null;
}

/** The counters below the allowance block. */
export interface FreepiUsageCounters {
  readonly requestsToday: number | null;
  readonly tokensToday: number | null;
  readonly lifetimeRequests: number | null;
  readonly creditBalance: number | null;
}

/** What one dashboard read learned. */
export interface FreepiAccountState {
  readonly keys: readonly FreepiKey[];
  readonly allowance: FreepiAllowance | null;
  readonly usage: FreepiUsageCounters | null;
  /** Vendor-reported suspension flag from `/api/sponsored-account`. */
  readonly suspended: boolean;
  /** True when the dashboard answered with a sign-in redirect. */
  readonly needsLogin: boolean;
}

const CREDITS_LEFT_RE = /([\d,]+)\s*of\s*([\d,]+)\s*credits left today/i;

function numberFrom(text: string | undefined): number | null {
  if (text === undefined) return null;
  const parsed = Number(text.replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Strips tags so a labelled tile can be matched regardless of its wrapper.
 *
 * React's server renderer splits adjacent text nodes with `<!-- -->`, so the
 * headline arrives as `4,000<!-- --> of <!-- -->4,000`. Those comments must go
 * before any `\s*` pattern can bridge the gap; leaving them in makes the regex
 * silently never match, which reads as "allowance unavailable" forever.
 */
function textOf(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ");
}

/**
 * Parses the allowance block out of `/dashboard/usage`.
 *
 * Returns `null` when the headline is absent: a signed-out response is a
 * redirect body, and a changed template is a different page. Both mean "no
 * number", never "zero left".
 */
export function parseFreepiAllowance(html: string): FreepiAllowance | null {
  const plain = textOf(html);
  const headline = CREDITS_LEFT_RE.exec(plain);
  if (headline === null) return null;
  const left = numberFrom(headline[1]);
  const cap = numberFrom(headline[2]);
  const usedMatch = /([\d,]+)\s+Used today/i.exec(plain);
  const resetsMatch = /([0-9]+\s*h\s*[0-9]+\s*m)\s+Resets in/i.exec(plain);
  return {
    left,
    cap,
    used: usedMatch ? numberFrom(usedMatch[1]) : left !== null && cap !== null ? Math.max(0, cap - left) : null,
    resetsIn: resetsMatch ? resetsMatch[1]!.replace(/\s+/g, " ").trim() : null,
  };
}

/** Parses the four counters below the allowance block. */
export function parseFreepiUsage(html: string): FreepiUsageCounters | null {
  const plain = textOf(html);
  if (!/Requests today/i.test(plain)) return null;
  // The page prints the label first and the value after it (`Requests today`
  // then `0`), unlike the allowance tiles which print the value first.
  const grab = (label: string): number | null => {
    const m = new RegExp(`${label}\\s+([\\d,]+)`, "i").exec(plain);
    return m ? numberFrom(m[1]) : null;
  };
  const tokens = /([\d,]+)\s+prompt\s*\+\s*([\d,]+)\s+completion/i.exec(plain);
  return {
    requestsToday: grab("Requests today"),
    tokensToday: tokens ? (numberFrom(tokens[1]) ?? 0) + (numberFrom(tokens[2]) ?? 0) : null,
    lifetimeRequests: grab("Lifetime requests"),
    creditBalance: grab("Credits balance"),
  };
}

/**
 * Extracts the active key from a `GET /api/sponsored-account` payload.
 *
 * The endpoint returns every key ever created, revoked ones included, so the
 * first entry is not necessarily usable — the caller filters on `status`.
 */
export function parseFreepiSponsoredAccount(payload: unknown): { keys: readonly FreepiKey[]; suspended: boolean } | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const rawKeys = Array.isArray(record.keys) ? record.keys : [];
  const keys: FreepiKey[] = [];
  for (const entry of rawKeys) {
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as Record<string, unknown>;
    const apiKey = typeof row.api_key === "string" ? row.api_key : null;
    if (apiKey === null) continue;
    keys.push({
      id: typeof row.id === "string" ? row.id : apiKey,
      apiKey,
      createdAt: typeof row.created_at === "string" ? row.created_at : null,
      revokedAt: typeof row.revoked_at === "string" ? row.revoked_at : null,
      status: typeof row.status === "string" ? row.status : "unknown",
    });
  }
  return { keys, suspended: record.suspended === true };
}

/** True when a dashboard response was the sign-in redirect rather than the page. */
export function isFreepiSignInRedirect(response: Response): boolean {
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location") ?? "";
    return location.includes("/sign-in");
  }
  return false;
}
