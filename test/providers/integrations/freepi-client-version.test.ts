import { describe, expect, test } from "bun:test";
import {
  fetchFreepiClientVersion,
  mapFreepiClientVersion,
} from "../../../src/providers/integrations/freepi/freepi-client-version";

const payload = {
  models: [
    { id: "particle", display_name: "Particle-1", access: "free_unlimited", usage_x: null },
    { id: "deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", access: "free_unlimited" },
    { id: "gpt-oss-20b", display_name: "GPT-OSS 20B", access: "free", usage_x: "0.2" },
    { id: "abliterated-large-flash", access: "premium_only", usage_x: "24", section: "defense" },
    { id: "amazon-ergo-1.0", display_name: "Amazon Ergo", access: "premium_only", usage_x: "4.3" },
    { id: "deepseek-v4.1-flash", display_name: "duplicate" },
    { nope: true },
  ],
};

describe("freepi client-version catalog", () => {
  test("maps access buckets, sections, and multipliers", () => {
    const rows = mapFreepiClientVersion(payload);
    expect(rows).not.toBeNull();
    expect(rows!.map((row) => [row.id, row.group, row.allowanceMultiplier])).toEqual([
      ["particle", "unlimited", null],
      ["deepseek-v4.1-flash", "unlimited", null],
      ["gpt-oss-20b", "allowance", 0.2],
      ["abliterated-large-flash", "defense", 24],
      ["amazon-ergo-1.0", "credits", 4.3],
    ]);
  });

  test("keeps published names and leaves unpublished limits unknown", () => {
    const rows = mapFreepiClientVersion(payload)!;
    expect(rows[0]).toMatchObject({
      name: "Particle-1",
      contextLimit: null,
      vision: false,
      reasoning: false,
      toolCall: false,
      intelligence: null,
      maker: null,
    });
    expect(rows[3]!.name).toBe("abliterated-large-flash");
  });

  test("rejects payloads without a usable model list", () => {
    expect(mapFreepiClientVersion({})).toBeNull();
    expect(mapFreepiClientVersion({ models: [] })).toBeNull();
    expect(mapFreepiClientVersion(null)).toBeNull();
  });

  test("a failed fetch reports null instead of throwing", async () => {
    const fetcher = Object.assign(async () => new Response("boom", { status: 503 }), {
      preconnect: fetch.preconnect,
    });
    expect(await fetchFreepiClientVersion({ fetcher })).toBeNull();
  });
});
