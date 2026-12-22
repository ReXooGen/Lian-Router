import { expect, test } from "bun:test";
import { parseZxCookieBatch } from "./zx-batch-cookies";

const TOKEN_COOKIE = "__Secure-next-auth.session-token";

test("extracts the session token value from pasted cookie headers", () => {
  const raw = [
    `${TOKEN_COOKIE}=eyJhbGciOi.payload.sig; __Host-next-auth.csrf-token=abc; device_fg=df_x`,
    "",
    "# comment",
    `${TOKEN_COOKIE}=plainvalue`,
  ].join("\n");
  expect(parseZxCookieBatch(raw)).toEqual([{ webCookie: "eyJhbGciOi.payload.sig" }, { webCookie: "plainvalue" }]);
});

test("accepts bare cookie values and JSON blocks", () => {
  expect(parseZxCookieBatch("bare-token-a\nbare-token-b\n")).toEqual([{ webCookie: "bare-token-a" }, { webCookie: "bare-token-b" }]);
  expect(parseZxCookieBatch(JSON.stringify([{ web_cookie: `${TOKEN_COOKIE}=json-value` }, { cookie: "other-value" }]))).toEqual([
    { webCookie: "json-value" },
    { webCookie: "other-value" },
  ]);
});

test("rejects separators and empty input", () => {
  expect(parseZxCookieBatch("   \n\n")).toEqual([]);
  expect(parseZxCookieBatch(`${TOKEN_COOKIE}=bad;value`)).toEqual([]);
});
