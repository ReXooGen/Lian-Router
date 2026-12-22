const TOKEN_COOKIE = "__Secure-next-auth.session-token";
const COOKIE_FIELDS = ["web_cookie", "webCookie", "cookie", "session_cookie"] as const;

export interface ZxCookieEntry {
  readonly webCookie: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function clean(value: string): string | null {
  const text = value.trim();
  if (!text || text.length > 8192 || /[\u0000-\u001f\u007f;]/.test(text)) return null;
  return text;
}

/** Reads a full `Cookie:` header line, accepting it only when every segment is a name=value pair. */
function fromHeader(line: string): string | null | undefined {
  const segments = line.split(";").map((segment) => segment.trim()).filter((segment) => segment.length > 0);
  const pairs: { readonly name: string; readonly value: string }[] = [];
  for (const segment of segments) {
    const separator = segment.indexOf("=");
    if (separator <= 0) return null;
    pairs.push({ name: segment.slice(0, separator).trim(), value: segment.slice(separator + 1) });
  }
  const token = pairs.find((pair) => pair.name === TOKEN_COOKIE);
  if (token) return clean(token.value);
  const named = pairs.find((pair) => (COOKIE_FIELDS as readonly string[]).includes(pair.name));
  return named ? clean(named.value) : undefined;
}

function fromField(value: string): string | null {
  return value.includes("=") ? (fromHeader(value) ?? null) : clean(value);
}

function jsonValue(text: string): unknown {
  if (!text.startsWith("{") && !text.startsWith("[")) return null;
  try { return JSON.parse(text) as unknown; } catch { return null; }
}

/**
 * Parses 12ZX web session cookies, one account per line or credential block.
 *
 * Accepts a full `Cookie:` header (the token name is picked out), a bare token
 * value, a `web_cookie: …` block line, or a JSON array of blocks.
 */
export function parseZxCookieBatch(raw: string): ZxCookieEntry[] {
  const text = raw.trim();
  if (!text) return [];
  const parsed = jsonValue(text);
  if (Array.isArray(parsed)) {
    return parsed.flatMap((item) => {
      const row = record(item);
      if (!row) return [];
      for (const field of COOKIE_FIELDS) {
        const value = row[field];
        if (typeof value !== "string") continue;
        const cookie = fromField(value);
        return cookie ? [{ webCookie: cookie }] : [];
      }
      return [];
    });
  }
  const single = record(parsed);
  if (single) {
    for (const field of COOKIE_FIELDS) {
      const value = single[field];
      if (typeof value !== "string") continue;
      const cookie = fromField(value);
      return cookie ? [{ webCookie: cookie }] : [];
    }
    return [];
  }

  const result: ZxCookieEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    const block = record(jsonValue(trimmed));
    if (block) {
      for (const field of COOKIE_FIELDS) {
        const value = block[field];
        if (typeof value !== "string") continue;
        const cookie = fromField(value);
        if (cookie) result.push({ webCookie: cookie });
        break;
      }
      continue;
    }
    const cookie = trimmed.includes("=") ? fromHeader(trimmed) : clean(trimmed);
    if (cookie) result.push({ webCookie: cookie });
  }
  return result;
}
