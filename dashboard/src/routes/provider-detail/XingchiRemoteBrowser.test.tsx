import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  keyInputForEvent,
  mapFrameClick,
  textInputForValue,
  xingchiBrowserTitle,
  xingchiBrowserVisible,
  XingchiRemoteBrowser,
} from "./XingchiRemoteBrowser";

describe("remote browser visibility gate", () => {
  test("remote-only capability shows the browser actions", () => {
    expect(xingchiBrowserVisible({ browserAvailable: true, localOnly: false, remoteBrowserEnabled: true })).toBe(true);
    expect(xingchiBrowserTitle(true)).toContain("running on this server");
  });

  test("local-only capability keeps the local browser actions", () => {
    expect(xingchiBrowserVisible({ browserAvailable: true, localOnly: true, remoteBrowserEnabled: false })).toBe(true);
    expect(xingchiBrowserTitle(false)).toContain("visible Chrome window");
  });

  test("missing browser or neither mode hides the actions", () => {
    expect(xingchiBrowserVisible(undefined)).toBe(false);
    expect(xingchiBrowserVisible({ browserAvailable: false, localOnly: true, remoteBrowserEnabled: true })).toBe(false);
    expect(xingchiBrowserVisible({ browserAvailable: true, localOnly: false, remoteBrowserEnabled: false })).toBe(false);
  });
});

describe("frame click mapping", () => {
  const frame = { width: 1280, height: 720 };

  test("maps the visible box to source coordinates", () => {
    expect(mapFrameClick(50, 25, { left: 0, top: 0, width: 640, height: 360 }, frame)).toEqual({ x: 100, y: 50 });
  });

  test("clamps border clicks into the viewport", () => {
    expect(mapFrameClick(-40, -20, { left: 0, top: 0, width: 640, height: 360 }, frame)).toEqual({ x: 0, y: 0 });
    expect(mapFrameClick(10_000, 10_000, { left: 0, top: 0, width: 640, height: 360 }, frame)).toEqual({ x: 1279, y: 719 });
  });

  test("a collapsed image cannot produce coordinates", () => {
    expect(mapFrameClick(10, 10, { left: 0, top: 0, width: 0, height: 360 }, frame)).toBeNull();
  });
});

describe("input wire mapping", () => {
  test("forwards only the allowed hardware keys", () => {
    expect(keyInputForEvent("Tab")).toEqual({ type: "key", key: "Tab" });
    expect(keyInputForEvent(" ")).toEqual({ type: "key", key: "Space" });
    expect(keyInputForEvent("a")).toBeNull();
    expect(keyInputForEvent("F5")).toBeNull();
  });

  test("text is bounded and empty text is not sent", () => {
    expect(textInputForValue("")).toBeNull();
    const long = "x".repeat(2_000);
    const payload = textInputForValue(long);
    expect(payload).toEqual({ type: "text", text: long.slice(0, 1_024) });
  });
});

describe("remote browser surface", () => {
  test("renders the server-browser explanation, masked text field, and key controls", () => {
    const markup = renderToStaticMarkup(createElement(XingchiRemoteBrowser, { flowId: "flow-1", active: true }));
    expect(markup).toContain("Browser runs on the VPS");
    expect(markup).toContain("Text to enter in browser");
    expect(markup).toContain('type="password"');
    expect(markup).toContain("Send");
    expect(markup).toContain("Backspace");
    expect(markup).toContain("→");
    expect(markup).toContain("Waiting for the server browser frame");
    expect(markup).not.toContain("imageBase64");
  });

  test("does not render credential controls as plain text", () => {
    const markup = renderToStaticMarkup(createElement(XingchiRemoteBrowser, { flowId: "flow-2", active: false }));
    expect(markup).not.toContain('type="text"');
  });
});
