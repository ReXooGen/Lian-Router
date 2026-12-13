/**
 * The catalog the Freepi CLI itself reads at startup.
 *
 * `https://api.freepi.ai/client-version` answers without a credential and
 * carries the vendor's live model list — id, display name, whether it is free,
 * which bucket it draws from, and its usage multiplier against the default
 * model. It is the same data the CLI renders in `/model`, so the dashboard no
 * longer has to scrape the marketing page.
 */
import { isRecord } from "../../../protocol/primitives";
import type { FreepiCatalogEntry, FreepiModelGroup } from "./freepi-models";

export const FREEPI_CLIENT_VERSION_URL = "https://api.freepi.ai/client-version";

function groupFor(access: unknown, section: unknown): FreepiModelGroup {
  if (access === "free_unlimited") return "unlimited";
  if (access === "free") return "allowance";
  return section === "defense" ? "defense" : "credits";
}

function multiplierFor(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Rows the dashboard can render. Capability limits are left unknown: the
 * version payload publishes no context window or modality flags, and guessing
 * them here would put invented facts in the UI.
 */
export function mapFreepiClientVersion(payload: unknown): readonly FreepiCatalogEntry[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.models)) return null;
  const rows: FreepiCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const value of payload.models) {
    if (!isRecord(value)) continue;
    const id = typeof value.id === "string" ? value.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const display = typeof value.display_name === "string" ? value.display_name.trim() : "";
    const fallbackName = typeof value.name === "string" ? value.name.trim() : "";
    rows.push({
      id,
      name: display || fallbackName || id,
      maker: null,
      group: groupFor(value.access, value.section),
      contextLimit: null,
      vision: false,
      reasoning: false,
      toolCall: false,
      intelligence: null,
      allowanceMultiplier: multiplierFor(value.usage_x),
    });
  }
  return rows.length > 0 ? rows : null;
}

export interface FreepiClientVersionFetchOptions {
  readonly fetcher?: typeof fetch;
  readonly signal?: AbortSignal;
}

export async function fetchFreepiClientVersion(
  options: FreepiClientVersionFetchOptions = {},
): Promise<readonly FreepiCatalogEntry[] | null> {
  const fetcher = options.fetcher ?? fetch;
  try {
    const response = await fetcher(FREEPI_CLIENT_VERSION_URL, {
      headers: { accept: "application/json" },
      signal: options.signal ?? AbortSignal.timeout(3_000),
    });
    if (!response.ok) return null;
    return mapFreepiClientVersion(await response.json());
  } catch {
    return null;
  }
}
