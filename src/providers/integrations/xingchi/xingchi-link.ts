/**
 * Linking a vendor dashboard session to a stored provider account.
 *
 * An `sk-` key authenticates inference only; every `/api/v1/user/*` read
 * answers 401 to it (measured 2026-12-01). Stats therefore need the dashboard
 * session JWT, and this module is the two ways to get one: paste a token pair
 * from the browser, or drive a local browser login. Both paths converge on the
 * same persisted session shape `data/xingchi-accounts.json` already uses.
 */
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  loginWithBrowser,
  type BrowserLoginOptions,
  type XingchiBrowserErrorCode,
  type XingchiLoginStep,
} from "./xingchi-browser-login";
import { readProfileOutcome } from "./xingchi-session";

export type XingchiLinkErrorCode =
  | "invalid_token"
  | "token_expired"
  | "profile_rejected"
  | "profile_unreachable"
  | "email_mismatch"
  | "not_found"
  | "invalid_request"
  | XingchiBrowserErrorCode;

export interface XingchiTokenInspection {
  readonly expMs: number;
  readonly email: string | null;
  readonly bnd: string | null;
}

export type XingchiTokenCheck =
  | { readonly ok: true; readonly token: XingchiTokenInspection }
  | { readonly ok: false; readonly code: "invalid_token" | "token_expired"; readonly error: string };

/**
 * Format + expiry check, before any network call.
 *
 * A dashboard JWT is three base64url segments with an `exp`; anything else is
 * a paste mistake, and an `exp` in the past would make the profile read a 401
 * that reads like a vendor outage.
 */
export function inspectAccessToken(accessToken: string): XingchiTokenCheck {
  const token = accessToken.trim();
  if (token.length === 0) {
    return { ok: false, code: "invalid_token", error: "access token is empty" };
  }
  const parts = token.split(".");
  if (parts.length !== 3 || token.length < 32) {
    return { ok: false, code: "invalid_token", error: "access token is not a JWT" };
  }
  let claims: { exp?: unknown; email?: unknown; bnd?: unknown };
  try {
    claims = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")) as typeof claims;
  } catch {
    return { ok: false, code: "invalid_token", error: "access token claims are not readable" };
  }
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    return { ok: false, code: "invalid_token", error: "access token has no expiry" };
  }
  const expMs = claims.exp * 1000;
  if (expMs <= Date.now()) {
    return { ok: false, code: "token_expired", error: "access token expired; log in again" };
  }
  return {
    ok: true,
    token: {
      expMs,
      email: typeof claims.email === "string" ? claims.email : null,
      bnd: typeof claims.bnd === "string" ? claims.bnd : null,
    },
  };
}

export interface XingchiValidatedSession {
  readonly email: string;
  readonly plan: string;
  readonly balance: number | null;
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: string;
  readonly bnd: string | null;
}

export type XingchiValidateResult =
  | { readonly ok: true; readonly session: XingchiValidatedSession }
  | { readonly ok: false; readonly code: XingchiLinkErrorCode; readonly error: string };

/** Confirms the token against the vendor and reads the resolved identity. */
export async function validateAccessToken(
  accessToken: string,
  refreshToken: string | null,
  fetcher: typeof fetch = fetch,
): Promise<XingchiValidateResult> {
  const check = inspectAccessToken(accessToken);
  if (!check.ok) return check;
  const read = await readProfileOutcome(accessToken.trim(), fetcher);
  if (read.kind === "unreachable") {
    // Not a bad paste and not a revoked session: the vendor never answered, so
    // callers must treat this as retryable instead of asking the operator to
    // re-link a token that is probably fine.
    return {
      ok: false,
      code: "profile_unreachable",
      error: "the vendor could not be reached; this key was stored without a session",
    };
  }
  if (read.kind === "rejected") {
    return {
      ok: false,
      code: "profile_rejected",
      error: "the vendor did not accept this token",
    };
  }
  const profile = read.data;
  const email = typeof profile["email"] === "string" ? profile["email"] : check.token.email;
  if (email === null) {
    return { ok: false, code: "profile_rejected", error: "the profile carries no email" };
  }
  const groups = Array.isArray(profile["allowed_groups"])
    ? profile["allowed_groups"].filter((group): group is string => typeof group === "string")
    : [];
  const role = typeof profile["role"] === "string" ? profile["role"] : "user";
  return {
    ok: true,
    session: {
      email,
      plan: groups.length > 0 ? groups.join(", ") : role,
      balance: typeof profile["balance"] === "number" ? profile["balance"] : null,
      accessToken: accessToken.trim(),
      refreshToken,
      expiresAt: new Date(check.token.expMs).toISOString(),
      bnd: check.token.bnd,
    },
  };
}

export type XingchiPasswordLoginResult =
  | { readonly ok: true; readonly session: XingchiValidatedSession }
  | {
      readonly ok: false;
      readonly code: XingchiBrowserErrorCode;
      /** Which login step failed; the dashboard renders it beside the code. */
      readonly step: XingchiLoginStep;
      readonly error: string;
    };

/**
 * Browser login, then the same profile validation the paste path uses.
 *
 * A login rotates that account's refresh token; the caller is responsible for
 * making sure the operator meant it.
 */
export async function loginAndValidate(
  email: string,
  password: string,
  fetcher: typeof fetch = fetch,
  browserOptions: BrowserLoginOptions = {},
): Promise<XingchiPasswordLoginResult> {
  if (email.trim().length === 0 || password.length === 0) {
    return {
      ok: false,
      code: "bad_credentials",
      step: "submit",
      error: "submit: email and password are required",
    };
  }
  const captured = await loginWithBrowser(email.trim(), password, browserOptions);
  if (!captured.ok) return captured;
  const validated = await validateAccessToken(
    captured.accessToken,
    captured.refreshToken,
    fetcher,
  );
  if (!validated.ok) {
    const expired = validated.code === "invalid_token" || validated.code === "token_expired";
    return {
      ok: false,
      code: expired ? "timeout" : "bad_credentials",
      step: expired ? "capture" : "submit",
      error: validated.error,
    };
  }
  return validated;
}

export function credentialsStorePath(): string {
  return process.env["XINGCHI_CREDENTIALS"] ?? join(process.cwd(), "data", "xingchi_credentials.json");
}

/**
 * Opt-in repair store, same file/shape the Python tool reads (email → password).
 *
 * Only called when the operator ticks "remember password"; the file is written
 * 0600. Nothing here logs the value.
 */
export async function rememberPassword(email: string, password: string): Promise<void> {
  const path = credentialsStorePath();
  let store: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      store = parsed as Record<string, unknown>;
    }
  } catch {
    // No store yet.
  }
  store[email.trim().toLowerCase()] = { password };
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(store, null, 2), { encoding: "utf8", mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => undefined);
  await rename(tmp, path);
}
