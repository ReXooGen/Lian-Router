import { describe, expect, test } from "bun:test";
import { parseZxCredentialBatch } from "./zx-batch-credentials";

describe("12ZX batch credentials", () => {
  test("parses one access token and optional web cookie per account", () => {
    expect(parseZxCredentialBatch(`access_token: api-token-a\nweb_cookie: web-cookie-a\n\naccess_token: api-token-b\nweb_cookie: web-cookie-b`)).toEqual([
      { accessToken: "api-token-a", webCookie: "web-cookie-a" },
      { accessToken: "api-token-b", webCookie: "web-cookie-b" },
    ]);
  });

  test("accepts one bare API access token per line", () => {
    expect(parseZxCredentialBatch(`raw-api-token-1
raw-api-token-2`)).toEqual([
      { accessToken: "raw-api-token-1" },
      { accessToken: "raw-api-token-2" },
    ]);
  });

  test("accepts JSON arrays and rejects rows without an access token", () => {
    expect(parseZxCredentialBatch(JSON.stringify([
      { access_token: "api-token-a", web_cookie: "web-cookie-a" },
      { accessToken: "api-token-b" },
      { web_cookie: "orphan-cookie" },
    ]))).toEqual([
      { accessToken: "api-token-a", webCookie: "web-cookie-a" },
      { accessToken: "api-token-b" },
    ]);
  });
});
