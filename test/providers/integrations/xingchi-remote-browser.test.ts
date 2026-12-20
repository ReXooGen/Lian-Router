import { expect, test } from "bun:test";
import { createXingchiManualBrowserControls, type XingchiManualBrowserTransport } from "../../../src/providers/integrations/xingchi/xingchi-browser-login";

function transport(page = { origin: "https://xingchiapi.com", path: "/login", authenticated: false }) {
  const calls: string[] = [];
  const cdp: XingchiManualBrowserTransport = {
    evaluate: async () => page,
    call: async (method) => {
      calls.push(method);
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 640, clientHeight: 480 } };
      if (method === "Page.captureScreenshot") return { data: "c3ludGhldGlj" };
      return {};
    },
  };
  return { cdp, calls, page };
}

test("frames and manual inputs are limited to exact vendor authentication paths", async () => {
  for (const path of ["/login", "/register", "/email-verify"]) {
    const fake = transport({ origin: "https://xingchiapi.com", path, authenticated: false });
    const controls = createXingchiManualBrowserControls(fake.cdp, () => true);
    expect(await controls.frame()).toEqual({ imageBase64: "c3ludGhldGlj", width: 640, height: 480 });
    await controls.input({ type: "click", x: 10, y: 20 });
    await controls.input({ type: "text", text: "user supplied" });
    await controls.input({ type: "key", key: "Tab" });
    expect(fake.calls).toContain("Input.insertText");
  }
  for (const page of [
    { origin: "https://attacker.example", path: "/login", authenticated: false },
    { origin: "http://xingchiapi.com", path: "/login", authenticated: false },
    { origin: "https://xingchiapi.com", path: "/dashboard", authenticated: false },
    { origin: "https://xingchiapi.com", path: "/keys", authenticated: false },
    { origin: "https://xingchiapi.com", path: "/login", authenticated: true },
  ]) {
    const fake = transport(page);
    const controls = createXingchiManualBrowserControls(fake.cdp, () => true);
    await expect(controls.frame()).rejects.toThrow();
    await expect(controls.input({ type: "text", text: "secret" })).rejects.toThrow();
    expect(fake.calls).toHaveLength(0);
  }
});

test("navigation during capture discards frame and stopped controls issue no CDP input", async () => {
  const fake = transport();
  const original = fake.cdp.call;
  fake.cdp.call = async (method, params) => {
    const result = await original(method, params);
    if (method === "Page.captureScreenshot") fake.page.path = "/dashboard";
    return result;
  };
  let allowed = true;
  const controls = createXingchiManualBrowserControls(fake.cdp, () => allowed);
  await expect(controls.frame()).rejects.toThrow();
  allowed = false;
  fake.calls.length = 0;
  await expect(controls.input({ type: "key", key: "Enter" })).rejects.toThrow();
  expect(fake.calls).toHaveLength(0);
});

test("browser controls reject out-of-viewport coordinates and oversized input", async () => {
  const fake = transport();
  const controls = createXingchiManualBrowserControls(fake.cdp, () => true);
  await expect(controls.input({ type: "click", x: 640, y: 0 })).rejects.toThrow();
  await expect(controls.input({ type: "click", x: 0.5, y: 0 })).rejects.toThrow();
  await expect(controls.input({ type: "text", text: "x".repeat(1025) })).rejects.toThrow();
  expect(fake.calls.some((method) => method.startsWith("Input."))).toBe(false);
});
