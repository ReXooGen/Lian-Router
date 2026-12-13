/**
 * Freepi CLI adapter spec.
 *
 * The dashboard origin (`inference.freepi.ai`) accepts API keys only, and those
 * keys answer for one model. The CLI origin (`api.freepi.ai`) accepts the
 * device-login JWT instead and answers for the whole published roster, so the
 * two credentials live on two providers rather than one origin switching base
 * URL per request.
 *
 * Measured 2026-12-14 with a live CLI token:
 *   - `POST /v1/chat/completions` with `glm-5.3-flash`, `stream: true` → 200
 *   - the same token on `inference.freepi.ai` → 401 `Invalid API key`
 *
 * The CLI stamps `x-client-version` plus an ad-context header on every call,
 * and the vendor counts one live session per distinct `x-session-id` value. The
 * vendor CLI persists a single id for its install; the gateway does the same by
 * deriving it from the account credential, because a fresh UUID per request
 * burned a session slot per request and hit the vendor's four-session cap.
 */
import { createHash } from "node:crypto";
import { GatewayError } from "../../../transport/gateway-error";
import type { ApiKeyProviderSpec } from "../configured-provider";

export const FREEPI_CLI_ORIGIN = "https://api.freepi.ai";

/** Mirrors the CLI version the vendor fingerprints (`package.json` 0.6.35). */
export const FREEPI_CLI_VERSION = "0.6.35";

/** One stable session id per credential, shaped like the UUID the CLI sends. */
function sessionIdFor(secret: Uint8Array | undefined): string {
  const hex = createHash("sha256")
    .update(secret ?? new Uint8Array())
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The vendor frees slots only when someone asks: `POST /session/reset` is what
 * its own `/close-other-session` command calls. Recovery runs at most once a
 * minute per credential so a persistent cap cannot turn every retry into a
 * reset storm.
 */
const lastResetAt = new Map<string, number>();
const RESET_INTERVAL_MS = 60_000;

async function freeSessionSlots(secret: Uint8Array): Promise<boolean> {
  const key = sessionIdFor(secret);
  const now = Date.now();
  if (now - (lastResetAt.get(key) ?? 0) < RESET_INTERVAL_MS) return false;
  lastResetAt.set(key, now);
  const token = new TextDecoder().decode(secret).trim();
  if (token.length === 0) return false;
  try {
    const response = await fetch(new URL("/session/reset", FREEPI_CLI_ORIGIN), {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export const FREEPI_CLI_SPEC: ApiKeyProviderSpec = {
  provider_id: "freepi-cli",
  base_url: FREEPI_CLI_ORIGIN,
  endpoint_paths_by_wire_family: {
    chat: "/v1/chat/completions",
  },
  supported_wire_families: ["chat"],
  extra_headers: {
    "x-client-version": FREEPI_CLI_VERSION,
    // Opt out of sponsored placements; the CLI sends the same value when no
    // ad context is attached to the turn.
    "x-ad-context": "none",
  },
  buildExtraHeaders: (context) => ({ "x-session-id": sessionIdFor(context.credential.secret) }),
  streaming_usage_mode: "include_usage",
  // The vendor refuses a fifth concurrent session with a 409 whose body names
  // the cap. Freeing the gateway's own stale slots and reporting the failure as
  // retryable lets the attempt loop run once more instead of failing the turn.
  onUpstreamFailure: async (error, context) => {
    if (!(error instanceof GatewayError) || error.status !== 409) return undefined;
    if (!/sessions?\b/i.test(error.message)) return undefined;
    const secret = context.credential.secret;
    if (secret === undefined || !(await freeSessionSlots(secret))) return undefined;
    return new GatewayError(
      "capacity_exhausted",
      409,
      "Freepi session slots were full; the gateway freed the stale ones and is retrying.",
      { providerId: "freepi-cli", providerStatus: 409 },
      "upstream",
    );
  },
};
