import { expect, test } from "bun:test";
import {
  emailFromAccessToken,
  isCompleteXingchiEntry,
  parseXingchiCredentialBatch,
} from "./xingchi-batch-credentials";

/** A dashboard JWT whose `email` claim is the given address. */
function accessToken(email: string): string {
  const claims = Buffer.from(JSON.stringify({ email, exp: 1_900_000_000 })).toString("base64url");
  return `header.${claims}.signature`;
}

const API_KEY = "sk-71d1b803863658d46638767b561ebaff365f6af975aa724c8a1ea3e0af365856";

/** The export the signup runner writes, sections and all. */
function exportBlock(email: string, suffix: string): string {
  return `# account
email: ${email}
password: (not captured)
referral: 6vmehfcm
captured_at: 2026-12-14T11:29:00.072Z
egress_ip: 182.8.68.236

# session
access_token: ${accessToken(email)}
refresh_token: rt_${suffix}

# api key
group_id: 4
group_name: Astra
key_id: 4327${suffix}
api_key: sk-${suffix}${"0".repeat(60)}`;
}

test("a sectioned export is one entry, not three", () => {
  const entries = parseXingchiCredentialBatch(exportBlock("first@example.com", "aaaa"));
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    identity: "first@example.com",
    refreshToken: "rt_aaaa",
  });
  expect(entries[0]?.apiKey.startsWith("sk-aaaa")).toBe(true);
  expect(entries[0]?.accessToken).toBe(accessToken("first@example.com"));
});

test("stacked exports become one entry each", () => {
  const entries = parseXingchiCredentialBatch(
    `${exportBlock("first@example.com", "aaaa")}\n\n${exportBlock("second@example.com", "bbbb")}`,
  );
  expect(entries.map((entry) => entry.identity)).toEqual(["first@example.com", "second@example.com"]);
  expect(entries.map((entry) => entry.refreshToken)).toEqual(["rt_aaaa", "rt_bbbb"]);
});

test("blank-line separated triples without headers still split", () => {
  const entries = parseXingchiCredentialBatch(
    `api_key: ${API_KEY}
access_token: ${accessToken("a@example.com")}
refresh_token: rt-1

api_key: sk-${"b".repeat(64)}
access_token: ${accessToken("b@example.com")}
refresh_token: rt-2`,
  );
  expect(entries).toHaveLength(2);
  expect(entries.map((entry) => entry.refreshToken)).toEqual(["rt-1", "rt-2"]);
});

test("a JSON array of triples is one entry per object", () => {
  const entries = parseXingchiCredentialBatch(
    JSON.stringify([
      { apiKey: API_KEY, accessToken: accessToken("one@example.com"), refreshToken: "rt-1" },
      { api_key: `sk-${"c".repeat(64)}`, access_token: accessToken("two@example.com") },
    ]),
  );
  expect(entries).toHaveLength(2);
  expect(entries[0]?.identity).toBe("one@example.com");
  expect(entries[1]?.identity).toBe("two@example.com");
  expect(isCompleteXingchiEntry(entries[0]!)).toBe(true);
});

test("a plain list of keys stays key-only and keeps no identity", () => {
  const entries = parseXingchiCredentialBatch(`sk-${"a".repeat(64)}\nsk-${"b".repeat(64)}`);
  expect(entries).toHaveLength(2);
  expect(entries[0]).toEqual({ apiKey: `sk-${"a".repeat(64)}` });
  expect(isCompleteXingchiEntry(entries[0]!)).toBe(false);
});

test("prose and rules between blocks never become accounts", () => {
  const entries = parseXingchiCredentialBatch(
    `=== accounts ===\n${exportBlock("first@example.com", "aaaa")}\n---------------------------------\n${exportBlock("second@example.com", "bbbb")}`,
  );
  expect(entries.map((entry) => entry.identity)).toEqual(["first@example.com", "second@example.com"]);
});

test("email comes from the token claim when the export omits the address", () => {
  const entries = parseXingchiCredentialBatch(
    `api_key: ${API_KEY}\naccess_token: ${accessToken("claimed@example.com")}`,
  );
  expect(entries[0]?.identity).toBe("claimed@example.com");
  expect(emailFromAccessToken("not-a-jwt")).toBeUndefined();
});

test("an empty paste yields nothing", () => {
  expect(parseXingchiCredentialBatch("   \n\n  ")).toEqual([]);
});

test("the summary file's bare-address layout parses one account per block", () => {
  const summary = [
    "a@example.com",
    `api_key: ${API_KEY}`,
    `access_token: ${accessToken("a@example.com")}`,
    "refresh_token: rt-1",
    "group: 3 GPT",
    "key_id: 432860",
    "claim: claimed +300",
    "b@example.com",
    `api_key: sk-${"b".repeat(64)}`,
    `access_token: ${accessToken("b@example.com")}`,
    "refresh_token: rt-2",
  ].join("\n");
  const entries = parseXingchiCredentialBatch(summary);
  expect(entries.map((entry) => entry.identity)).toEqual(["a@example.com", "b@example.com"]);
  expect(entries.map((entry) => entry.refreshToken)).toEqual(["rt-1", "rt-2"]);
});

test("a bare address never becomes a credential", () => {
  const entries = parseXingchiCredentialBatch("someone-with-a-long-address@example.com");
  expect(entries).toEqual([]);
});
