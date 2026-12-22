const ACCESS_FIELDS = ["access_token", "accessToken", "token"] as const;
const COOKIE_FIELDS = ["web_cookie", "webCookie", "cookie", "session_cookie"] as const;

export interface ZxCredentialEntry {
  readonly accessToken: string;
  readonly webCookie?: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstString(value: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const field = value[key];
    if (typeof field === "string" && field.trim()) return field.trim();
  }
  return undefined;
}

function entry(value: Record<string, unknown>): ZxCredentialEntry | null {
  const accessToken = firstString(value, ACCESS_FIELDS);
  if (!accessToken) return null;
  const webCookie = firstString(value, COOKIE_FIELDS);
  return { accessToken, ...(webCookie ? { webCookie } : {}) };
}

function jsonValue(text: string): unknown {
  if (!text.startsWith("{") && !text.startsWith("[")) return null;
  try { return JSON.parse(text) as unknown; } catch { return null; }
}

/** Parses one 12ZX access-token/web-cookie pair per credential block. */
export function parseZxCredentialBatch(raw: string): ZxCredentialEntry[] {
  const text = raw.trim();
  if (!text) return [];
  const parsed = jsonValue(text);
  if (Array.isArray(parsed)) return parsed.flatMap((item) => { const row = record(item); const found = row && entry(row); return found ? [found] : []; });
  const single = record(parsed);
  if (single) { const found = entry(single); return found ? [found] : []; }

  const result: ZxCredentialEntry[] = [];
  let current: Record<string, string> = {};
  const flush = () => {
    const found = entry(current);
    if (found) result.push(found);
    current = {};
  };
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    const parsedLine = record(jsonValue(trimmed));
    if (parsedLine) { flush(); const found = entry(parsedLine); if (found) result.push(found); continue; }
    const match = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!match) {
      if (firstString(current, ACCESS_FIELDS) !== undefined) flush();
      current.access_token = trimmed;
      continue;
    }
    const key = (match[1] ?? "").toLowerCase();
    const value = (match[2] ?? "").trim();
    if (!value) continue;
    if (current[key] !== undefined && firstString(current, ACCESS_FIELDS) !== undefined) flush();
    current[key] = value;
  }
  flush();
  return result;
}
