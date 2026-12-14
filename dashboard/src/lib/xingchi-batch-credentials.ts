/**
 * Batch credentials for the Xingchi provider.
 *
 * A Xingchi key authenticates inference only; quota and the daily check-in need
 * the vendor dashboard session (`/api/v1/user/*` answers 401 to an `sk-` key).
 * So one usable Xingchi account is a triple — API key plus access and refresh
 * token — and pasting ten accounts means ten triples, not ten keys.
 *
 * The parser accepts the shapes those triples actually arrive in:
 *
 * - `key: value` blocks separated by blank lines (`api_key` / `access_token` /
 *   `refresh_token`), including the sectioned export that also carries
 *   `# account` / `# session` / `# api key` headers;
 * - a JSON array of objects, or newline-delimited JSON objects;
 * - a plain list of `sk-` keys, which stay key-only accounts.
 *
 * A key-only entry is still valid: the account routes inference and the
 * operator links a session later. The caller decides whether that is worth
 * surfacing as a warning.
 */

const API_KEY_FIELDS = ["api_key", "apiKey", "key", "secret", "token", "sk"] as const;
const ACCESS_FIELDS = [
  "access_token",
  "accessToken",
  "access",
  "auth_token",
  "session_token",
  "sessionToken",
] as const;
const REFRESH_FIELDS = ["refresh_token", "refreshToken", "refresh"] as const;
const EMAIL_FIELDS = ["email", "account", "login", "username"] as const;

export interface XingchiCredentialEntry {
  /** The `sk-` key that authenticates inference. */
  readonly apiKey: string;
  /** Dashboard JWT; absent on a key-only paste. */
  readonly accessToken?: string;
  readonly refreshToken?: string;
  /** Best-effort owner: an explicit `email` field, else the JWT's own claim. */
  readonly identity?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function firstString(record: Record<string, unknown>, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const value = record[field];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/**
 * The `email` claim of a dashboard JWT, so a pasted triple names its account
 * even when the export omits the address.
 */
export function emailFromAccessToken(token: string): string | undefined {
  const segment = token.split(".")[1];
  if (segment === undefined) return undefined;
  try {
    // `atob`, not `Buffer`: this module runs in the dashboard bundle, where
    // `Buffer` does not exist. The ReferenceError was caught by the same
    // try/catch that guards malformed JSON, so every browser-side paste
    // silently lost its identity and fell back to `xingchi-N` labels.
    const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const claims = JSON.parse(atob(padded)) as { email?: unknown };
    return typeof claims.email === "string" && claims.email.includes("@") ? claims.email : undefined;
  } catch {
    return undefined;
  }
}

function entryFromRecord(record: Record<string, unknown>): XingchiCredentialEntry | undefined {
  const apiKey = firstString(record, API_KEY_FIELDS);
  if (apiKey === undefined) return undefined;
  const accessToken = firstString(record, ACCESS_FIELDS);
  const refreshToken = firstString(record, REFRESH_FIELDS);
  const identity = firstString(record, EMAIL_FIELDS)
    ?? (accessToken === undefined ? undefined : emailFromAccessToken(accessToken));
  return {
    apiKey,
    ...(accessToken !== undefined ? { accessToken } : {}),
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

function parsedJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

const KEY_VALUE = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/;
/** A bare line that is an address, not a credential. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** A bare line that is a credential: an `sk-` key, a `rt_` refresh, or a JWT. */
const CREDENTIAL_SHAPE = /^(?:sk[-_]|rt[-_]|[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)/;

/**
 * Splits a paste into one entry per account.
 *
 * Blocks are accumulated line by line rather than on blank lines: a sectioned
 * export puts `# account`, `# session` and `# api key` in three blank-line
 * separated chunks, and those are one account, not three. The boundary that
 * matters is the second API key — the moment one appears while the current
 * entry already has one, that entry is finished.
 */
export function parseXingchiCredentialBatch(raw: string): XingchiCredentialEntry[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];

  const whole = parsedJson(trimmed);
  if (Array.isArray(whole)) {
    return whole
      .map((item) => asRecord(item))
      .flatMap((record) => (record === undefined ? [] : (entryFromRecord(record) ?? [])));
  }
  const single = asRecord(whole);
  if (single !== undefined) {
    const entry = entryFromRecord(single);
    return entry === undefined ? [] : [entry];
  }

  const entries: XingchiCredentialEntry[] = [];
  let current: Record<string, unknown> = {};

  const flush = () => {
    const entry = entryFromRecord(current);
    if (entry !== undefined) entries.push(entry);
    current = {};
  };

  for (const line of trimmed.split(/\r?\n/)) {
    const text = line.trim();
    if (text.length === 0 || text.startsWith("#") || text.startsWith("//")) continue;

    const json = asRecord(parsedJson(text));
    if (json !== undefined) {
      flush();
      const entry = entryFromRecord(json);
      if (entry !== undefined) entries.push(entry);
      continue;
    }

    const match = KEY_VALUE.exec(text);
    if (match === null) {
      // A bare line is classified by shape, never by length: the summary file
      // puts the address on its own line above the credentials, and a 34
      // character email would otherwise import as an `sk-`-less "key" for an
      // account that has no key at all.
      if (EMAIL_SHAPE.test(text)) {
        if (firstString(current, API_KEY_FIELDS) !== undefined) flush();
        current["email"] = text;
      } else if (CREDENTIAL_SHAPE.test(text)) {
        if (firstString(current, API_KEY_FIELDS) !== undefined) flush();
        current["api_key"] = text;
      }
      continue;
    }

    const key = (match[1] ?? "").toLowerCase();
    const value = (match[2] ?? "").trim();
    if (value.length === 0) continue;
    // A key that already carries a value in the open entry means the paste
    // moved on to the next account: `email` twice, `api_key` twice, and the
    // block boundary is wherever the first repeat lands. Without this, ten
    // stacked exports would fold into one entry holding the last token pair.
    if (current[key] !== undefined && firstString(current, API_KEY_FIELDS) !== undefined) flush();
    current[key] = value;
  }
  flush();
  return entries;
}

/** Entries that can drive both inference and the quota/check-in reads. */
export function isCompleteXingchiEntry(entry: XingchiCredentialEntry): boolean {
  return entry.accessToken !== undefined;
}
